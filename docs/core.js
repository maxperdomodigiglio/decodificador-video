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
           rsGroupCount, rsGroupShape, rsGroupOf, blockLocation, formatRanges, humanBytes, humanTime };
})(typeof self !== "undefined" ? self : globalThis);
