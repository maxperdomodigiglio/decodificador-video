/* Decodificador de video — worker de lectura de QR (uno por núcleo).
 * Recibe un fotograma (ImageBitmap o píxeles RGBA), lee todos los QR con ZXing (WebAssembly),
 * valida el hash de cada bloque y devuelve los bloques ya decodificados. */
"use strict";
importScripts("vendor/zxing-reader.js", "core.js");

const BASE = self.location.href.replace(/[^/]*$/, "");
let ready = false;
const readyP = ZXingWASM.prepareZXingModule({
  overrides: {
    locateFile: (path, prefix) => (path.endsWith(".wasm") ? BASE + "vendor/" + path : prefix + path),
  },
  fireImmediately: true,
}).then(() => {
  ready = true;
  self.postMessage({ type: "ready", offscreen: typeof OffscreenCanvas !== "undefined" });
}).catch((e) => self.postMessage({ type: "fatal", error: String(e) }));

let canvas = null, ctx = null;

function toImageData(m) {
  if (m.bitmap) {
    let w = m.bitmap.width, h = m.bitmap.height;
    if (m.maxH && h > m.maxH) { w = Math.round((w * m.maxH) / h); h = m.maxH; }
    if (!canvas || canvas.width !== w || canvas.height !== h) {
      canvas = new OffscreenCanvas(w, h);
      ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.imageSmoothingQuality = "high";
    }
    ctx.drawImage(m.bitmap, 0, 0, w, h);
    m.bitmap.close();
    return ctx.getImageData(0, 0, w, h);
  }
  return new ImageData(new Uint8ClampedArray(m.buffer), m.width, m.height);
}

async function read(img, opts) {
  try {
    return await ZXingWASM.readBarcodes(img, opts);
  } catch (e) {
    return [];
  }
}

self.onmessage = async (ev) => {
  const m = ev.data;
  if (m.type !== "frame") return;
  if (!ready) await readyP;
  const t0 = performance.now();
  let img;
  try {
    img = toImageData(m);
  } catch (e) {
    self.postMessage({ type: "result", id: m.id, scene: m.scene, items: [], polys: [], n: 0, ms: 0 });
    return;
  }
  const base = { formats: ["QRCode"], tryHarder: true, tryRotate: !!m.rotate, tryInvert: false, tryDownscale: true,
                 maxNumberOfSymbols: Math.max(2, (m.expected || 1) + 2) };
  const found = new Map();
  for (const r of await read(img, base)) if (r.isValid && r.text) found.set(r.text, r.position);
  if (found.size < (m.expected || 1)) {
    // segundo intento: otro binarizador + quitar ruido (artefactos de compresión / cámara)
    for (const r of await read(img, { ...base, binarizer: "GlobalHistogram", tryDenoise: true }))
      if (r.isValid && r.text && !found.has(r.text)) found.set(r.text, r.position);
  }
  const items = [], transfer = [];
  for (const text of found.keys()) {
    const it = await DV.parseQR(text);
    if (!it) continue;
    if (it.payload) transfer.push(it.payload.buffer);
    items.push(it);
  }
  const sx = m.bitmap ? 1 : 1;
  const polys = [];
  for (const p of found.values()) {
    if (!p) continue;
    polys.push([p.topLeft, p.topRight, p.bottomRight, p.bottomLeft].map((q) => [q.x * sx, q.y * sx]));
  }
  self.postMessage({ type: "result", id: m.id, scene: m.scene, items, polys, n: found.size,
                     w: img.width, h: img.height, ms: performance.now() - t0 }, transfer);
};
