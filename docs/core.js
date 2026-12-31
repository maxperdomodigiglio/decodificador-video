/* Decodificador de video — núcleo compartido (página, workers de lectura y de almacenamiento).
 * Mismo formato que app.py:
 *   M:<FID>:<base45(JSON)>                          metadatos
 *   D:<FID>:<índice>:<total>:<hash16>:<base45>     bloque de datos
 *   P:<FID>:<grupo>:<fila>:<hash16>:<base45>       paridad Reed-Solomon
 */
(function (g) {
  "use strict";

  // ---------------- Base45 (RFC 9285) ----------------
  const B45 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";
  const B45DEC = new Int16Array(256).fill(-1);
  for (let i = 0; i < 45; i++) B45DEC[B45.charCodeAt(i)] = i;

  function b45decode(s) {
    const n = s.length, rem = n % 3;
    if (rem === 1) throw new Error("Base45: longitud inválida");
    const full = n - rem;
    const out = new Uint8Array((full / 3) * 2 + (rem ? 1 : 0));
    let o = 0;
    for (let i = 0; i < full; i += 3) {
      const c = B45DEC[s.charCodeAt(i)], d = B45DEC[s.charCodeAt(i + 1)], e = B45DEC[s.charCodeAt(i + 2)];
      if (c < 0 || d < 0 || e < 0) throw new Error("Base45: carácter inválido");
      const x = c + d * 45 + e * 2025;
      if (x > 0xffff) throw new Error("Base45: fuera de rango");
      out[o++] = x >> 8;
      out[o++] = x & 0xff;
    }
    if (rem === 2) {
      const c = B45DEC[s.charCodeAt(full)], d = B45DEC[s.charCodeAt(full + 1)];
      if (c < 0 || d < 0) throw new Error("Base45: carácter inválido");
      const y = c + d * 45;
      if (y > 255) throw new Error("Base45: fuera de rango");
      out[o++] = y;
    }
    return out;
  }

  function hex(buf) {
    const b = new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, "0");
    return s;
  }

  async function chunkHash(payload) {
    const d = await crypto.subtle.digest("SHA-256", payload);
    return hex(d).slice(0, 16).toUpperCase();
  }

  const FID_RE = /^[0-9A-F]{8}$/;

  /** Texto de un QR → objeto. null si no es nuestro; {k:"X"} si el bloque llegó corrupto. */
  async function parseQR(text) {
    if (!text || text.length < 11 || text[1] !== ":") return null;
    const kind = text[0];
    try {
      if (kind === "M") {
        const p1 = text.indexOf(":", 2);
        const fid = text.slice(2, p1);
        if (!FID_RE.test(fid)) return null;
        const meta = JSON.parse(new TextDecoder("ascii").decode(b45decode(text.slice(p1 + 1))));
        return { k: "M", fid, meta };
      }
      if (kind === "D" || kind === "P") {
        const parts = [];
        let pos = 0;
        for (let i = 0; i < 5; i++) {
          const q = text.indexOf(":", pos);
          if (q < 0) return null;
          parts.push(text.slice(pos, q));
          pos = q + 1;
        }
        const [, fid, a, b, h] = parts;
        if (!FID_RE.test(fid)) return null;
        const payload = b45decode(text.slice(pos));
        if ((await chunkHash(payload)) !== h) return { k: "X", fid };
        return { k: kind, fid, a: parseInt(a, 10), b: parseInt(b, 10), payload };
      }
    } catch (e) {
      return null;
    }
    return null;
  }

  // ---------------- Reed-Solomon sobre GF(256) (Cauchy) ----------------
  const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
  (function () {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x; LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 510; i++) EXP[i] = EXP[i - 255];
  })();
  const MUL = new Uint8Array(65536);
  for (let a = 1; a < 256; a++) for (let b = 1; b < 256; b++) MUL[(a << 8) | b] = EXP[LOG[a] + LOG[b]];
  const INV = new Uint8Array(256);
  for (let a = 1; a < 256; a++) INV[a] = EXP[(255 - LOG[a]) % 255];
  const RS_KMAX = 200, RS_MMAX = 56;
  const RS_C = new Uint8Array(RS_MMAX * RS_KMAX);   // C[j][t] = 1/(j ^ (MMAX+t))
  for (let j = 0; j < RS_MMAX; j++)
    for (let t = 0; t < RS_KMAX; t++) RS_C[j * RS_KMAX + t] = INV[j ^ (RS_MMAX + t)];

  function gfMatInv(A, n) {   // A: Array de filas (Uint8Array n)
    const M = A.map((row, i) => {
      const r = new Uint8Array(2 * n);
      r.set(row);
      r[n + i] = 1;
      return r;
    });
    for (let col = 0; col < n; col++) {
      let piv = col;
      while (piv < n && M[piv][col] === 0) piv++;
      if (piv === n) throw new Error("matriz singular");
      [M[col], M[piv]] = [M[piv], M[col]];
      const inv = INV[M[col][col]] << 8;
      for (let x = 0; x < 2 * n; x++) M[col][x] = MUL[inv | M[col][x]];
      for (let r = 0; r < n; r++) {
        const f = M[r][col];
        if (r === col || f === 0) continue;
        const fb = f << 8;
        for (let x = 0; x < 2 * n; x++) M[r][x] ^= MUL[fb | M[col][x]];
      }
    }
    return M.map((r) => r.slice(n));
  }

  function rsGroupCount(rs, total) {
    const W = rs.I * rs.k;
    const full = Math.floor(total / W), R = total % W;
    return full * rs.I + Math.min(rs.I, R);
  }
  function rsGroupShape(rs, total, gi) {     // → {start, step, kg, mg}
    const W = rs.I * rs.k, w = Math.floor(gi / rs.I), d = gi % rs.I;
    const R = Math.min(W, total - w * W);
    const kg = Math.max(0, Math.ceil((R - d) / rs.I));
    const mg = kg ? Math.min(rs.m, Math.max(1, Math.ceil(kg / rs.N))) : 0;
    return { start: w * W + d, step: rs.I, kg, mg };
  }
  function rsGroupOf(rs, idx) {
    const W = rs.I * rs.k;
    return Math.floor(idx / W) * rs.I + (idx % W) % rs.I;
  }

  /** Parte del video y segundo donde aparece el bloque idx (igual que block_location en app.py). */
  function blockLocation(meta, idx) {
    if (!meta || meta.subset) return null;
    const rs = meta.rs, K = meta.K, cols = meta.cols, L = meta.lead;
    const j = idx + (rs ? Math.floor(idx / (rs.I * rs.k)) * rs.I * rs.m : 0);
    const p = j + Math.floor(j / (K - 1)) + 1;
    const f = L + Math.floor(p / cols);
    const fpp = meta.fpp || 0;
    const part = fpp ? Math.floor(f / fpp) : 0;
    return { part: part + 1, t: ((f - part * fpp) * meta.rep) / meta.fps };
  }

  // ---------------- lector rápido (misma geometría que app.py) ----------------
  function fitVersion(W, H, cols, rows, mp) {
    const m = Math.floor(Math.min(Math.floor(W / cols), Math.floor(H / rows)) / mp) - 8;
    return Math.min(40, Math.floor((m - 17) / 4));
  }
  /** Con los metadatos: resolución original, puntos por lado y posición de cada QR. null si no se sabe. */
  function fastLayout(meta) {
    if (!meta || !meta.grid || !meta.mp || !meta.ver) return null;
    const [cols, rows] = meta.grid, mp = meta.mp, n = 17 + 4 * meta.ver, size = n * mp;
    let W = meta.W, H = meta.H, st = meta.st || 8;
    if (!W) {        // videos de versiones anteriores: la resolución se deduce de la versión del QR
      const r = [[1920, 1080], [2560, 1440], [3840, 2160]].find(([w, h]) => fitVersion(w, h, cols, rows, mp) === meta.ver);
      if (!r) return null;
      [W, H] = r;
    }
    const cw = Math.floor(W / cols), ch = Math.floor(H / rows), cells = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const x = c * cw + Math.floor((cw - size) / 2), y = r * ch + Math.floor((ch - size) / 2);
      cells.push([x - (x % st), y - (y % st)]);
    }
    return { W, H, mp, n, cells };
  }
  /** Lee los puntos de un QR (1 = negro) mirando el centro de cada módulo, a cualquier resolución.
   *  im: {data, w, h, stride (bytes por fila), px (bytes por píxel), off} */
  function sampleCell(im, lay, c) {
    const n = lay.n, sx = im.w / lay.W, sy = im.h / lay.H, [x0, y0] = lay.cells[c];
    const k = Math.max(1, Math.min(4, Math.round((lay.mp * sx) / 2)));      // k×k muestras por módulo
    const xs = new Int32Array(n * k), ys = new Int32Array(n * k);
    for (let i = 0; i < n; i++) for (let j = 0; j < k; j++) {
      const f = lay.mp * (i + 0.25 + (0.5 * (j + 0.5)) / k);
      xs[i * k + j] = Math.min(im.w - 1, Math.floor((x0 + f) * sx)) * im.px + im.off;
      ys[i * k + j] = Math.min(im.h - 1, Math.floor((y0 + f) * sy)) * im.stride;
    }
    const out = new Uint8Array(n * n), d = im.data, lim = 127 * k * k;
    for (let r = 0; r < n; r++) for (let q = 0; q < n; q++) {
      let s = 0;
      for (let a = 0; a < k; a++) { const y = ys[r * k + a]; for (let b = 0; b < k; b++) s += d[y + xs[q * k + b]]; }
      out[r * n + q] = s > lim ? 0 : 1;
    }
    return out;
  }
  /** Puntos de un QR → bloque ya validado (o null). */
  async function readBits(ZX, bits, n) {
    const S = 2, w = (n + 8) * S, px = new Uint32Array(w * w).fill(0xffffffff);
    for (let r = 0; r < n; r++) for (let q = 0; q < n; q++) if (bits[r * n + q]) {
      const o = (r + 4) * S * w + (q + 4) * S;
      px[o] = px[o + 1] = px[o + w] = px[o + w + 1] = 0xff000000;
    }
    try {
      const res = await ZX.readBarcodes(new ImageData(new Uint8ClampedArray(px.buffer), w, w),
        { formats: ["QRCode"], isPure: true, tryHarder: false, tryRotate: false, tryInvert: false, tryDownscale: false,
          maxNumberOfSymbols: 1 });
      return res.length && res[0].isValid ? await parseQR(res[0].text) : null;
    } catch (e) { return null; }
  }

  // ---------------- utilidades ----------------
  function formatRanges(idx) {   // idx ordenado
    const out = [];
    let i = 0;
    while (i < idx.length) {
      let j = i;
      while (j + 1 < idx.length && idx[j + 1] === idx[j] + 1) j++;
      out.push(i === j ? `${idx[i]}` : `${idx[i]}-${idx[j]}`);
      i = j + 1;
    }
    return out;
  }
  function humanBytes(n) {
    if (n == null) return "—";
    const u = ["B", "KB", "MB", "GB", "TB"];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return i ? `${n.toFixed(1)} ${u[i]}` : `${n} B`;
  }
  function humanTime(s) {
    s = Math.max(0, Math.round(s));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    const mm = String(m).padStart(2, "0"), ss = String(x).padStart(2, "0");
    return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  g.DV = { b45decode, hex, chunkHash, parseQR, MUL, INV, RS_C, RS_KMAX, RS_MMAX, gfMatInv,
           rsGroupCount, rsGroupShape, rsGroupOf, blockLocation, fastLayout, sampleCell, readBits, formatRanges, humanBytes, humanTime };
})(typeof self !== "undefined" ? self : globalThis);
