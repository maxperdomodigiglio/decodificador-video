/* Decodificador de video — worker de almacenamiento.
 * Guarda cada bloque en su posición dentro de un archivo del "Origin Private File System" (OPFS)
 * del navegador: no ocupa RAM, sobrevive a recargas y permite archivos grandes.
 * Si el navegador no tiene OPFS, usa memoria. Aplica Reed-Solomon y verifica el SHA-256 final. */
"use strict";
if (typeof importScripts === "function") importScripts("core.js", "vendor/sha256.umd.min.js");
const D = (typeof self !== "undefined" ? self : globalThis).DV;

// ------------------------------------------------------------------ almacenamiento
class MemBackend {
  constructor() { this.kind = "memory"; this.data = new Map(); this.par = new Map(); }
  async open() {}
  writeData(idx, cb, payload) { this.data.set(idx, payload.slice()); }
  readData(idx, cb, len) {
    const out = new Uint8Array(len), d = this.data.get(idx);
    if (d) out.set(d.subarray(0, len));
    return out;
  }
  writePar(p, cb, payload) { this.par.set(p, payload.slice()); }
  readPar(p, cb) { const out = new Uint8Array(cb), d = this.par.get(p); if (d) out.set(d); return out; }
  saveState() {}
  async sha256(size, cb) {
    const h = await hashwasm.createSHA256();
    h.init();
    const T = Math.ceil(size / cb);
    for (let i = 0; i < T; i++) h.update(this.readData(i, cb, i < T - 1 ? cb : size - (T - 1) * cb));
    return h.digest("hex");
  }
  async finalFile(size, cb, name) {
    const T = Math.ceil(size / cb), parts = [];
    for (let i = 0; i < T; i++) parts.push(this.readData(i, cb, i < T - 1 ? cb : size - (T - 1) * cb));
    return new File(parts, name, { type: "application/octet-stream" });
  }
  async remove() { this.data.clear(); this.par.clear(); }
  close() {}
}

class OpfsBackend {
  constructor(fid) { this.kind = "opfs"; this.fid = fid; this.h = {}; this.fh = {}; }
  async open() {
    const root = await navigator.storage.getDirectory();
    this.root = root;
    this.dir = await root.getDirectoryHandle("dv-" + this.fid, { create: true });
    for (const n of ["datos.part", "paridad.part", "estado.json", "recv.bin", "par.bin"]) {
      this.fh[n] = await this.dir.getFileHandle(n, { create: true });
      this.h[n] = await this.fh[n].createSyncAccessHandle();
    }
  }
  writeData(idx, cb, payload) { this.h["datos.part"].write(payload, { at: idx * cb }); }
  readData(idx, cb, len) { const b = new Uint8Array(len); this.h["datos.part"].read(b, { at: idx * cb }); return b; }
  writePar(p, cb, payload) { this.h["paridad.part"].write(payload, { at: p * cb }); }
  readPar(p, cb) { const b = new Uint8Array(cb); this.h["paridad.part"].read(b, { at: p * cb }); return b; }
  _put(name, bytes) { const h = this.h[name]; if (!h) return; h.truncate(0); h.write(bytes, { at: 0 }); h.flush(); }
  saveState(json, recv, par) {
    this._put("estado.json", new TextEncoder().encode(json));
    if (recv) this._put("recv.bin", recv);
    if (par) this._put("par.bin", par);
    for (const n of ["datos.part", "paridad.part"]) if (this.h[n]) this.h[n].flush();
  }
  async sha256(size) {
    const h = await hashwasm.createSHA256();
    h.init();
    const fh = this.h["datos.part"], step = 8 << 20, buf = new Uint8Array(step);
    for (let at = 0; at < size; at += step) {
      const n = Math.min(step, size - at);
      const view = n === step ? buf : buf.subarray(0, n);
      fh.read(view, { at });
      h.update(view);
    }
    return h.digest("hex");
  }
  async finalFile(size) {
    // Se cierran los archivos de datos (el navegador no deja leerlos con el candado abierto);
    // el estado sigue abierto para poder guardarlo.
    for (const n of ["datos.part", "paridad.part"]) {
      const h = this.h[n];
      if (!h) continue;
      if (n === "datos.part") { h.truncate(size); h.flush(); }
      h.close();
      delete this.h[n];
    }
    return await this.fh["datos.part"].getFile();
  }
  close() { for (const k in this.h) { try { this.h[k].close(); } catch (e) {} } this.h = {}; }
  async remove() { this.close(); await this.root.removeEntry("dv-" + this.fid, { recursive: true }); }
}

let OPFS_OK = null;
async function opfsAvailable() {
  if (OPFS_OK !== null) return OPFS_OK;
  try {
    const root = await navigator.storage.getDirectory();
    const fh = await root.getFileHandle(".dv-test", { create: true });
    const h = await fh.createSyncAccessHandle();
    h.close();
    await root.removeEntry(".dv-test");
    OPFS_OK = true;
  } catch (e) {
    OPFS_OK = false;
  }
  return OPFS_OK;
}

// ------------------------------------------------------------------ sesión (un archivo en recepción)
class Session {
  constructor(fid, backend) {
    this.fid = fid; this.be = backend;
    this.meta = null; this.total = null; this.cb = null; this.lastLen = null; this.rs = null;
    this.recv = null; this.par = null; this.pending = new Map(); this.pendingPar = new Map();
    this.stats = { nuevos: 0, duplicados: 0, corruptos: 0, paridad: 0, recuperados: 0 };
    this.done = false; this.verified = null; this.sha = null; this.message = ""; this.lastSave = 0;
    this.updated = Date.now();
  }
  toJSON() {
    return JSON.stringify({ fid: this.fid, meta: this.meta, total: this.total, cb: this.cb, lastLen: this.lastLen,
      rs: this.rs, stats: this.stats, done: this.done, verified: this.verified, sha: this.sha,
      message: this.message, updated: this.updated });
  }
  restore(j, recv, par) {
    Object.assign(this, { meta: j.meta, total: j.total, cb: j.cb, lastLen: j.lastLen, rs: j.rs, done: j.done,
      verified: j.verified, sha: j.sha, message: j.message || "", updated: j.updated || Date.now() });
    Object.assign(this.stats, j.stats || {});
    if (this.total) this.recv = recv && recv.length === this.total ? recv : new Uint8Array(this.total);
    if (this.rs && this.total) {
      const n = D.rsGroupCount(this.rs, this.total) * this.rs.m;
      this.par = par && par.length === n ? par : new Uint8Array(n);
    }
  }
  save(force) {
    const now = Date.now();
    if (!force && now - this.lastSave < 2000) return;
    this.lastSave = now;
    try { this.be.saveState(this.toJSON(), this.recv, this.par); } catch (e) {}
  }
  ensureTotal(total) {
    if (this.total == null) {
      this.total = total; this.recv = new Uint8Array(total); this.ensureRS(null); return true;
    }
    return this.total === total;
  }
  ensureRS(rs) {
    if (!this.rs && rs) this.rs = rs;
    if (this.rs && this.total && !this.par) this.par = new Uint8Array(D.rsGroupCount(this.rs, this.total) * this.rs.m);
  }
  flushPending() {
    if (this.cb == null || this.total == null) return;
    for (const [i, pl] of this.pending) if (i < this.total) this.writeData(i, pl);
    this.pending.clear();
    if (this.par) {
      for (const [key, pl] of this.pendingPar) { const [g, j] = key.split(":").map(Number); this.writePar(g, j, pl); }
      this.pendingPar.clear();
    }
  }
  writeData(idx, payload) {
    if (this.recv[idx]) return false;
    if (idx < this.total - 1 && payload.length !== this.cb) { this.stats.corruptos++; return false; }
    this.be.writeData(idx, this.cb, payload);
    if (idx === this.total - 1) this.lastLen = payload.length;
    this.recv[idx] = 1; this.stats.nuevos++; this.updated = Date.now();
    return true;
  }
  writePar(g, j, payload) {
    const m = this.rs.m, p = g * m + j;
    if (!this.par || j >= m || p >= this.par.length || this.par[p] || payload.length !== this.cb) return false;
    this.be.writePar(p, this.cb, payload);
    this.par[p] = 1; this.stats.paridad++; this.updated = Date.now();
    return true;
  }
  setMeta(meta) {
    if (!this.meta || (this.meta.subset && !meta.subset)) this.meta = meta;
    if (!this.ensureTotal(meta.total)) { this.message = "Metadatos inconsistentes con los bloques recibidos."; return; }
    if (meta.rs) this.ensureRS(meta.rs);
    if (this.cb == null) this.cb = meta.cb;
    this.flushPending();
  }
  addData(idx, total, payload) {
    if (!this.ensureTotal(total) || idx >= this.total) { this.stats.corruptos++; return false; }
    if (this.recv[idx]) { this.stats.duplicados++; return false; }
    if (this.cb == null) {
      if (idx < this.total - 1 || this.total === 1) { this.cb = payload.length; this.flushPending(); }
      else { if (!this.pending.has(idx)) this.pending.set(idx, payload); return false; }
    }
    const ok = this.writeData(idx, payload);
    this.flushPending();
    return ok;
  }
  addParity(g, j, payload) {
    if (this.cb == null) this.cb = payload.length;
    this.flushPending();
    if (!this.par) { if (this.pendingPar.size < 5000) this.pendingPar.set(`${g}:${j}`, payload); return false; }
    const p = g * this.rs.m + j;
    if (j >= this.rs.m || p >= this.par.length) return false;
    if (this.par[p]) { this.stats.duplicados++; return false; }
    return this.writePar(g, j, payload);
  }
  received() { let n = 0; if (this.recv) for (let i = 0; i < this.recv.length; i++) if (this.recv[i]) n++; return n; }
  isComplete() { return !!this.recv && this.received() === this.total; }
  recoverableInfo() {
    if (!this.recv || !this.rs || !this.par) return { groups: [], blocks: 0, set: null };
    const ng = D.rsGroupCount(this.rs, this.total), m = this.rs.m;
    const cnt = new Int32Array(ng);
    for (let i = 0; i < this.total; i++) if (!this.recv[i]) cnt[D.rsGroupOf(this.rs, i)]++;
    const groups = [], set = new Uint8Array(ng);
    let blocks = 0;
    for (let gi = 0; gi < ng; gi++) {
      if (!cnt[gi]) continue;
      let pc = 0;
      for (let j = 0; j < m; j++) pc += this.par[gi * m + j];
      if (cnt[gi] <= pc) { groups.push(gi); blocks += cnt[gi]; set[gi] = 1; }
    }
    return { groups, blocks, set };
  }
  recover() {
    const { groups } = this.recoverableInfo();
    if (!groups.length || this.cb == null) return 0;
    const cb = this.cb, T = this.total, rs = this.rs, m = rs.m, K = D.RS_KMAX, MUL = D.MUL, C = D.RS_C;
    const size = this.meta ? this.meta.size : null;
    let n = 0;
    for (const gi of groups) {
      const { start, step, kg, mg } = D.rsGroupShape(rs, T, gi);
      const members = [], missT = [];
      for (let t = 0; t < kg; t++) { const i = start + t * step; members.push(i); if (!this.recv[i]) missT.push(t); }
      if (missT.some((t) => members[t] === T - 1) && size == null) continue;
      const rows = [];
      for (let j = 0; j < mg && rows.length < missT.length; j++) if (this.par[gi * m + j]) rows.push(j);
      const e = missT.length;
      // síndromes: paridad ⊕ Σ C[j,t]·dato_t de los bloques recibidos
      const S = rows.map((j) => this.be.readPar(gi * m + j, cb));
      for (let t = 0; t < kg; t++) {
        const i = members[t];
        if (!this.recv[i]) continue;
        const Li = i < T - 1 ? cb : this.lastLen || 0;
        const d = this.be.readData(i, cb, Li);
        for (let r = 0; r < e; r++) {
          const c = C[rows[r] * K + t] << 8, Sr = S[r];
          for (let x = 0; x < Li; x++) Sr[x] ^= MUL[c | d[x]];
        }
      }
      const A = rows.map((j) => Uint8Array.from(missT.map((t) => C[j * K + t])));
      const Ai = D.gfMatInv(A, e);
      for (let a = 0; a < e; a++) {
        const X = new Uint8Array(cb);
        for (let b = 0; b < e; b++) {
          const c = Ai[a][b] << 8;
          if (!c) continue;
          const Sb = S[b];
          for (let x = 0; x < cb; x++) X[x] ^= MUL[c | Sb[x]];
        }
        const i = members[missT[a]];
        const L = i < T - 1 ? cb : size - (T - 1) * cb;
        this.be.writeData(i, cb, X.subarray(0, L));
        if (i === T - 1) this.lastLen = L;
        this.recv[i] = 2;
        n++;
      }
    }
    this.stats.recuperados += n;
    this.save(true);
    return n;
  }
  async finalize() {
    if (this.done) return true;
    if (!this.isComplete()) this.recover();
    if (!this.isComplete()) {
      this.message = `Faltan ${(this.total - this.received()).toLocaleString("es-AR")} bloques.`;
      return false;
    }
    const size = this.meta ? this.meta.size : (this.total - 1) * this.cb + (this.lastLen || 0);
    const sha = await this.be.sha256(size, this.cb);
    this.sha = sha;
    if (this.meta) {
      this.verified = sha === this.meta.sha256;
      if (!this.verified) {
        this.message = "El SHA-256 final NO coincide. Borrá la recepción y volvé a escanear.";
        this.save(true);
        return false;
      }
    }
    this.done = true;
    this.message = this.verified ? "Archivo reconstruido y SHA-256 verificado." :
      "Archivo reconstruido, pero no llegaron los metadatos: no se pudo verificar el SHA-256.";
    this.save(true);
    return true;
  }
  fileName() {
    const n = (this.meta && this.meta.name) || `archivo_${this.fid}.bin`;
    return n.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_");
  }
  summary(full) {
    const T = this.total || 0, got = this.received();
    const out = { fid: this.fid, name: this.meta ? this.meta.name : null, size: this.meta ? this.meta.size : null,
      sha256: this.meta ? this.meta.sha256 : null, total: T, got, missing: T ? T - got : 0, stats: this.stats,
      meta: this.meta, cb: this.cb, done: this.done, verified: this.verified, sha: this.sha, message: this.message,
      storage: this.be.kind, updated: this.updated };
    if (!full) return out;
    // mapa de bloques (hasta 4000 celdas: fracción recibida 0..255, y si hubo recuperados)
    if (T) {
      const B = Math.min(T, 4000), bins = new Uint8Array(B), rec = new Uint8Array(B);
      for (let b = 0; b < B; b++) {
        const a = Math.floor((b * T) / B), z = Math.max(a + 1, Math.floor(((b + 1) * T) / B));
        let s = 0, r = 0;
        for (let i = a; i < z; i++) { if (this.recv[i]) s++; if (this.recv[i] === 2) r = 1; }
        bins[b] = Math.round((255 * s) / (z - a));
        rec[b] = r;
      }
      out.bins = bins; out.recBins = rec;
    }
    if (T && !this.done) {
      const ri = this.recoverableInfo();
      out.recoverable = ri.blocks;
      const need = [];
      for (let i = 0; i < T; i++) if (!this.recv[i] && !(ri.set && ri.set[D.rsGroupOf(this.rs, i)])) need.push(i);
      const ranges = D.formatRanges(need);
      out.needCount = need.length;
      out.ranges = ranges.slice(0, 40);
      out.rangeCount = ranges.length;
      const joined = ranges.join(",");
      out.token = need.length && this.cb ? (joined.length < 20000 ? `QRV:${this.fid}:${this.cb}:${joined}` : "") : "";
    }
    return out;
  }
}

// ------------------------------------------------------------------ gestor de sesiones
const sessions = new Map();
let current = null;

async function getSession(fid) {
  let s = sessions.get(fid);
  if (!s) {
    const be = (await opfsAvailable()) ? new OpfsBackend(fid) : new MemBackend();
    await be.open();
    s = new Session(fid, be);
    sessions.set(fid, s);
  }
  return s;
}

async function loadSaved() {
  if (!(await opfsAvailable())) return;
  const root = await navigator.storage.getDirectory();
  for await (const [name, handle] of root.entries()) {
    if (handle.kind !== "directory" || !name.startsWith("dv-")) continue;
    const fid = name.slice(3);
    try {
      const read = async (n) => { try { return await (await handle.getFileHandle(n)).getFile(); } catch (e) { return null; } };
      const st = await read("estado.json");
      if (!st || !st.size) continue;
      const j = JSON.parse(await st.text());
      const rv = await read("recv.bin"), pv = await read("par.bin");
      const be = new OpfsBackend(fid);
      await be.open();
      const s = new Session(fid, be);
      s.restore(j, rv ? new Uint8Array(await rv.arrayBuffer()) : null, pv ? new Uint8Array(await pv.arrayBuffer()) : null);
      sessions.set(fid, s);
      if (!current || s.updated > (sessions.get(current)?.updated || 0)) current = fid;
    } catch (e) {
      post({ type: "log", msg: `No pude abrir la recepción guardada ${fid}: ${e}` });
    }
  }
}

function post(msg, transfer) { (typeof self !== "undefined" ? self : globalThis).postMessage(msg, transfer || []); }

function sessionList() {
  return [...sessions.values()].sort((a, b) => b.updated - a.updated).map((s) => s.summary(false));
}

let lastStatus = 0, statusTimer = null;
function sendStatus(force) {
  const now = Date.now();
  if (!force && now - lastStatus < 300) {
    if (!statusTimer) statusTimer = setTimeout(() => { statusTimer = null; sendStatus(true); }, 320);
    return;
  }
  lastStatus = now;
  const s = current ? sessions.get(current) : null;
  post({ type: "status", current, summary: s ? s.summary(true) : null, list: sessionList(),
         opfs: OPFS_OK });
}

async function maybeFinish(s) {
  if (s.done || !s.total) return;
  const missing = s.total - s.received();
  if (missing === 0 || (missing > 0 && missing === s.recoverableInfo().blocks)) {
    if (await s.finalize()) await sendFile(s);
  }
}

async function sendFile(s) {
  const size = s.meta ? s.meta.size : (s.total - 1) * s.cb + (s.lastLen || 0);
  let file = await s.be.finalFile(size, s.cb, s.fileName()), name = s.fileName();
  const z = s.meta && s.meta.z;
  if (z && s.verified && typeof DecompressionStream !== "undefined") {   // viajó comprimido: descomprimirlo
    try {
      const b = await new Response(file.stream().pipeThrough(new DecompressionStream("gzip"))).blob();
      if (b.size !== z.s) throw new Error("tamaño inesperado");
      name = String(z.n).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_");
      file = new File([b], name, { type: "application/octet-stream" });
    } catch (e) { post({ type: "log", msg: "Llegó bien, pero no pude descomprimirlo acá: se descarga como .gz." }); }
  }
  post({ type: "file", fid: s.fid, name, file, verified: s.verified, sha: s.sha });
}

const queue = [];
let busy = false;
async function pump() {
  if (busy) return;
  busy = true;
  try {
    while (queue.length) {
      const m = queue.shift();
      await handle(m);
    }
  } finally {
    busy = false;
  }
}

async function handle(m) {
  try {
    if (m.type === "init") {
      await opfsAvailable();
      await loadSaved();
      sendStatus(true);
    } else if (m.type === "items") {
      let nuevos = 0;
      const touched = new Set();
      for (const it of m.items) {
        const s = await getSession(it.fid);
        if (s.done) continue;
        touched.add(s);
        current = it.fid;
        if (it.k === "M") s.setMeta(it.meta);
        else if (it.k === "D") nuevos += s.addData(it.a, it.b, it.payload) ? 1 : 0;
        else if (it.k === "P") s.addParity(it.a, it.b, it.payload);
        else if (it.k === "X") s.stats.corruptos++;
      }
      for (const s of touched) { s.save(false); await maybeFinish(s); }
      sendStatus(false);
    } else if (m.type === "finalize") {
      const s = sessions.get(m.fid || current);
      if (s) {
        s.save(true);
        if (await s.finalize()) await sendFile(s);
      }
      sendStatus(true);
    } else if (m.type === "download") {
      const s = sessions.get(m.fid || current);
      if (s && s.done) await sendFile(s);
    } else if (m.type === "select") {
      if (sessions.has(m.fid)) current = m.fid;
      sendStatus(true);
    } else if (m.type === "delete") {
      const s = sessions.get(m.fid);
      if (s) { await s.be.remove(); sessions.delete(m.fid); }
      if (current === m.fid) current = sessions.size ? sessionList()[0].fid : null;
      sendStatus(true);
    } else if (m.type === "flush") {
      for (const s of sessions.values()) s.save(true);
    }
  } catch (e) {
    post({ type: "log", msg: "Error interno: " + (e && e.message ? e.message : e) });
  }
}

if (typeof importScripts === "function") {
  self.onmessage = (ev) => { queue.push(ev.data); pump(); };
} else if (typeof module !== "undefined") {
  module.exports = { Session, MemBackend };
}
