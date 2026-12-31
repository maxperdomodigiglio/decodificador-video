/* Decodificador de video — lectura rápida de un archivo de video.
 * En lugar de reproducirlo, lo decodifica con WebCodecs tan rápido como dé la máquina (usa el decodificador de
 * video de la gráfica, integrada o dedicada, si hay). Con los metadatos sabe dónde está cada punto de cada QR:
 * mira solo esos puntos del brillo de la imagen, sin buscar los códigos ni convertir colores. */
"use strict";
self.module = { exports: {} }; self.exports = self.module.exports;
importScripts("vendor/mediabunny.js");
const MB = Object.keys(self.module.exports).length ? self.module.exports : self.Mediabunny;
delete self.module; delete self.exports;
importScripts("vendor/zxing-reader.js", "core.js");

const BASE = self.location.href.replace(/[^/]*$/, "");
const readyP = ZXingWASM.prepareZXingModule({
  overrides: { locateFile: (p, pre) => (p.endsWith(".wasm") ? BASE + "vendor/" + p : pre + p) }, fireImmediately: true });

let yBuf = null, canvas = null, ctx = null;
/** Imagen del cuadro lista para muestrear: el plano de brillo si se puede; si no, RGBA. */
async function pixels(sample, forceRGB) {
  const f = sample.toVideoFrame();
  try {
    if (!forceRGB && (f.format === "I420" || f.format === "NV12")) {
      const size = f.allocationSize();
      if (!yBuf || yBuf.length < size) yBuf = new Uint8Array(size);
      const lay = await f.copyTo(yBuf);
      const r = f.visibleRect;
      return { data: yBuf, w: r.width, h: r.height, stride: lay[0].stride, px: 1, off: lay[0].offset };
    }
    const w = f.displayWidth, h = f.displayHeight;
    if (!canvas || canvas.width !== w || canvas.height !== h) {
      canvas = new OffscreenCanvas(w, h);
      ctx = canvas.getContext("2d", { willReadFrequently: true });
    }
    ctx.drawImage(f, 0, 0, w, h);
    const img = ctx.getImageData(0, 0, w, h);
    return { data: img.data, w, h, stride: w * 4, px: 4, off: 1, img };
  } finally { f.close(); }
}

async function run(m) {
  await readyP;
  const input = new MB.Input({ formats: MB.ALL_FORMATS, source: new MB.BlobSource(m.file) });
  const track = await input.getPrimaryVideoTrack();
  if (!track || !(await track.canDecode())) return { ok: false, why: "codec" };
  const dur = await track.computeDuration();
  const sink = new MB.VideoSampleSink(track);
  const metas = new Map(Object.entries(m.metas || {}));
  const send = (items) => {
    if (items.length) self.postMessage({ type: "items", items }, items.filter((i) => i.payload).map((i) => i.payload.buffer));
  };

  // 1) metadatos: están en los primeros segundos (las partes 2, 3… se reconocen por su ID)
  let lay = null, last = -1;
  for await (const s of sink.samples(0, 6.5)) {
    if (s.timestamp - last < 0.2) { s.close(); continue; }
    last = s.timestamp;
    const p = await pixels(s, true);
    s.close();
    const rs = await ZXingWASM.readBarcodes(p.img, { formats: ["QRCode"], tryHarder: true, tryRotate: false, tryInvert: false });
    for (const r of rs) {
      const it = r.isValid && (await DV.parseQR(r.text));
      if (!it) continue;
      if (it.k === "M") { metas.set(it.fid, it.meta); send([it]); }
      if (metas.has(it.fid)) lay = DV.fastLayout(metas.get(it.fid));
    }
    if (lay) break;
    if (rs.length && metas.size) break;
  }
  if (!lay) return { ok: false, why: "layout" };

  // 2) lectura completa
  const C = lay.cells.length, cells = lay.cells.map(() => ({ bits: null, done: false }));
  let hits = 0, qr = 0, frames = 0, t0 = performance.now(), lastPost = 0;
  for await (const s of sink.samples()) {
    frames++;
    const t = s.timestamp;
    const p = await pixels(s, false);
    s.close();
    const items = [];
    for (let c = 0; c < C; c++) {
      const st = cells[c];
      const bits = DV.sampleCell(p, lay, c);
      if (st.bits) {                       // ¿el mismo QR que en el cuadro anterior?
        let d = 0;
        for (let i = 0; i < bits.length; i++) if (bits[i] !== st.bits[i]) d++;
        if (d > bits.length * 0.05) st.done = false;
      }
      st.bits = bits;
      if (st.done) continue;
      const it = await DV.readBits(ZXingWASM, bits, lay.n);
      if (it && it.k !== "X") { st.done = true; qr++; items.push(it); if (it.k !== "M") hits++; }
    }
    send(items);
    if (!hits && t > 10) return { ok: false, why: "nada" };
    const now = performance.now();
    if (now - lastPost > 300) {
      lastPost = now;
      self.postMessage({ type: "progress", t, dur, qr, frames, x: t / Math.max(0.001, (now - t0) / 1000) });
    }
  }
  return { ok: hits > 0, hits, qr, frames, dur, secs: (performance.now() - t0) / 1000 };
}

self.onmessage = (ev) => {
  run(ev.data).then((r) => self.postMessage({ type: "end", ...r }))
    .catch((e) => self.postMessage({ type: "end", ok: false, why: String((e && e.message) || e) }));
};
