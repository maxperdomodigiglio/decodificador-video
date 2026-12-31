/* Decodificador de video — lógica de la página.
 * Fuente (video / cámara / pantalla) → fotogramas → workers ZXing (en paralelo) → worker de almacenamiento.
 * En modo archivo, cada QR distinto ("escena") se lee al menos una vez: si todos los lectores están
 * ocupados, el video se pausa hasta que se libera uno. */
"use strict";
(() => {
  const $ = (id) => document.getElementById(id);
  const NW = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 4) - 1));
  const SCENE_THR = 6;      // diferencia media de la miniatura para decir "cambió el QR"
  const MAX_SCENE = 6;      // máximo de fotogramas por escena (videos con QR repetidos)
  const HAS_RVFC = "requestVideoFrameCallback" in HTMLVideoElement.prototype;
  const previewVideo = $("video");
  let video = previewVideo;          // en modo YouTube pasa a ser el "sumidero" de la captura

  const S = {
    workers: [], idle: [], offscreen: true, ready: 0, jobId: 0,
    expected: 1, meta: null, summary: null, current: null,
    mode: null, running: false, files: [], fileIdx: 0, maxH: 0,
    qr: 0, frames: 0, t0: 0, scene: null, sceneId: 0, prevThumb: null,
    waiting: null, pausedForWorkers: false, stream: null,
    lastMT: null, deltas: [], frameDur: null, okStreak: 0, seeking: false, userRate: 1, rate: 1, gaps: 0,
    polys: null, polysW: 1, polysH: 1, downloadFid: null, downloadUrl: null,
    rescanEnd: null, rescanDone: null, endResolve: null, objUrl: null, objFile: null,
  };

  // ------------------------------------------------------------ utilidades de UI
  const fmt = (n) => (n == null ? "—" : Number(n).toLocaleString("es-AR"));
  function setStatus(msg) { $("status").textContent = msg; }
  function css(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }

  function checkCompat() {
    const miss = [];
    if (!window.Worker) miss.push("Web Workers");
    if (!window.WebAssembly) miss.push("WebAssembly");
    if (!window.crypto || !crypto.subtle) miss.push("criptografía (abrí la página por https)");
    if (miss.length) {
      $("compat").textContent = "Tu navegador no soporta: " + miss.join(", ") +
        ". Probá con Chrome, Edge, Firefox o Safari actualizados.";
      $("compat").hidden = false;
      return false;
    }
    return true;
  }

  // ------------------------------------------------------------ pestañas accesibles
  const tabs = ["yt", "file", "cam", "screen"];
  function selectTab(name, focus) {
    for (const t of tabs) {
      const on = t === name;
      const tab = $("tab-" + t);
      tab.setAttribute("aria-selected", on ? "true" : "false");
      tab.tabIndex = on ? 0 : -1;
      $("panel-" + t).hidden = !on;
      if (on && focus) tab.focus();
    }
  }
  tabs.forEach((t, i) => {
    const el = $("tab-" + t);
    el.addEventListener("click", () => selectTab(t));
    el.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight") selectTab(tabs[(i + 1) % tabs.length], true);
      else if (e.key === "ArrowLeft") selectTab(tabs[(i + tabs.length - 1) % tabs.length], true);
      else return;
      e.preventDefault();
    });
  });

  // ------------------------------------------------------------ lectores (workers ZXing)
  function startWorkers() {
    for (let i = 0; i < NW; i++) {
      const w = new Worker("worker-decode.js");
      w.onmessage = (ev) => onDecode(w, ev.data);
      w.onerror = (e) => setStatus("Error en un lector: " + (e.message || e));
      S.workers.push(w);
    }
  }

  function onDecode(w, m) {
    if (m.type === "ready") {
      S.ready++;
      S.offscreen = S.offscreen && m.offscreen;
      S.idle.push(w);
      updateButtons();
      return;
    }
    if (m.type === "fatal") { setStatus("No se pudo cargar el lector de QR: " + m.error); return; }
    if (m.type !== "result") return;
    S.idle.push(w);
    S.qr += m.n;
    if (m.items.length) {
      const tr = [];
      for (const it of m.items) if (it.payload) tr.push(it.payload.buffer);
      store.postMessage({ type: "items", items: m.items }, tr);
    }
    if (S.scene && m.scene === S.scene.id) {
      S.scene.pending = false;
      S.scene.found = Math.max(S.scene.found, m.n);
      if (S.scene.found >= S.expected) S.scene.done = true;
    }
    if (m.polys) { S.polys = m.polys; S.polysW = m.w || 1; S.polysH = m.h || 1; drawOverlay(); }
    if (S.pausedForWorkers && S.running) {
      S.pausedForWorkers = false;
      if (S.waiting) { const sc = S.waiting; S.waiting = null; dispatch(sc, false); }
      video.play().catch(() => {});
    }
  }

  const grab = document.createElement("canvas");
  const grabCtx = grab.getContext("2d", { willReadFrequently: true });

  function dispatch(scene, rotate) {
    const w = S.idle.pop();
    if (!w) return false;
    if (scene) scene.pending = true;
    const job = { type: "frame", id: ++S.jobId, scene: scene ? scene.id : 0, expected: S.expected,
                  rotate: !!rotate, maxH: S.maxH,
                  layout: S.mode === "cam" || S.mode === "screen" ? null : S.layout };
    const fail = () => { S.idle.push(w); if (scene) scene.pending = false; };
    if (S.offscreen && window.createImageBitmap) {
      createImageBitmap(video).then((bmp) => w.postMessage({ ...job, bitmap: bmp }, [bmp])).catch(fail);
    } else {
      let W = video.videoWidth, H = video.videoHeight;
      if (!W || !H) { fail(); return true; }
      if (S.maxH && H > S.maxH) { W = Math.round((W * S.maxH) / H); H = S.maxH; }
      grab.width = W; grab.height = H;
      grabCtx.drawImage(video, 0, 0, W, H);
      const img = grabCtx.getImageData(0, 0, W, H);
      w.postMessage({ ...job, buffer: img.data.buffer, width: W, height: H }, [img.data.buffer]);
    }
    return true;
  }

  // miniatura para detectar cambio de QR
  const th = document.createElement("canvas");
  th.width = 160; th.height = 90;
  const thCtx = th.getContext("2d", { willReadFrequently: true });
  function thumb() {
    thCtx.drawImage(video, 0, 0, 160, 90);
    const d = thCtx.getImageData(0, 0, 160, 90).data, g = new Uint8Array(160 * 90);
    for (let i = 0; i < g.length; i++) g[i] = d[i * 4 + 1];
    return g;
  }
  function meanDiff(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; }

  // ------------------------------------------------------------ bucle de fotogramas
  function scheduleFrame() {
    if (!S.running) return;
    if (HAS_RVFC) video.requestVideoFrameCallback(onFrame);
    else setTimeout(onFrame, 1000 / 30);
  }

  // ¿Se salteó algún fotograma? (el navegador descarta fotogramas si no llega a mostrarlos todos)
  // Si pasa, se vuelve atrás al último fotograma leído y se baja la velocidad: ningún QR se pierde.
  function guardGaps(md) {
    const mt = md && md.mediaTime != null ? md.mediaTime : video.currentTime;
    if (S.lastMT != null) {
      const gap = mt - S.lastMT;
      if (gap > 0.004 && gap < (S.frameDur || 1)) { S.deltas.push(gap); if (S.deltas.length >= 4) S.frameDur = Math.min(...S.deltas.slice(-32)); }
      if (S.frameDur && Math.abs(gap) < S.frameDur * 0.25) return "same";
      if (S.frameDur && gap > S.frameDur * 1.6 && !S.seeking) {
        S.gaps++;
        S.okStreak = 0;
        S.rate = Math.max(0.25, S.rate * 0.7);
        S.seeking = true;
        video.pause();
        video.addEventListener("seeked", () => {
          S.seeking = false;
          video.playbackRate = S.rate;
          if (S.running && !S.pausedForWorkers) video.play().catch(() => {});
        }, { once: true });
        video.currentTime = S.lastMT + S.frameDur * 0.5;
        return "seek";
      }
    }
    S.lastMT = mt;
    if (++S.okStreak > 120 && S.rate < S.userRate) {         // estable: volver a acelerar de a poco
      S.rate = Math.min(S.userRate, S.rate * 1.15);
      video.playbackRate = S.rate;
      S.okStreak = 0;
    }
    return "ok";
  }

  function resetTiming(rate) {
    S.lastMT = null; S.deltas = []; S.frameDur = null; S.okStreak = 0; S.seeking = false;
    S.userRate = rate; S.rate = rate;
    video.playbackRate = rate;
  }

  function onFrame(now, md) {
    if (!S.running) return;
    if (!video.videoWidth) { scheduleFrame(); return; }
    if (S.mode === "file" || S.mode === "rescan") {
      if (S.seeking || guardGaps(md) !== "ok") { scheduleFrame(); return; }
      S.frames++;
      const t = thumb();
      const d = S.prevThumb && S.prevThumb.length === t.length ? meanDiff(t, S.prevThumb) : 999;
      S.prevThumb = t;
      if (!S.scene || d > SCENE_THR || S.scene.frames >= MAX_SCENE)
        S.scene = { id: ++S.sceneId, frames: 0, found: 0, pending: false, done: false };
      S.scene.frames++;
      if (!S.scene.done && !S.scene.pending && !dispatch(S.scene, false)) {
        S.waiting = S.scene;               // nadie libre: pausar hasta que se libere un lector
        S.pausedForWorkers = true;
        video.pause();
      } else if (S.idle.length === 0 && !video.paused) {
        S.pausedForWorkers = true;          // todos ocupados: pausa preventiva para no saltear QR
        video.pause();
      }
      if (S.mode === "rescan" && S.rescanEnd != null && video.currentTime >= S.rescanEnd) endSegment();
    } else if (S.mode === "yt") {
      // Captura del reproductor de YouTube: sin compresión, los cuadros iguales son idénticos → misma lógica de escenas
      S.frames++;
      const t = thumb();
      const d = S.prevThumb && S.prevThumb.length === t.length ? meanDiff(t, S.prevThumb) : 999;
      S.prevThumb = t;
      if (!S.scene || d > SCENE_THR || S.scene.frames >= 30) {
        if (S.scene && !S.scene.done && !S.scene.found && !S.scene.pending && S.scene.tries === 0) S.lost++;
        S.scene = { id: ++S.sceneId, frames: 0, found: 0, pending: false, done: false, tries: 0 };
      }
      S.scene.frames++;
      if (!S.scene.done && !S.scene.pending && dispatch(S.scene, false)) S.scene.tries++;
    } else {
      S.frames++;
      dispatch(null, true);                  // cámara / pantalla: leer cada vez que haya un lector libre
    }
    scheduleFrame();
  }

  function endSegment() {
    const r = S.endResolve;
    S.endResolve = null;
    S.rescanEnd = null;
    if (r) r();
  }

  function drawOverlay() {
    if (S.mode === "yt") return;
    const c = $("overlay");
    const r = c.getBoundingClientRect();
    if (!r.width) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(r.width * dpr); c.height = Math.round(r.height * dpr);
    const ctx = c.getContext("2d");
    ctx.clearRect(0, 0, c.width, c.height);
    if (!S.polys || !S.polys.length || !video.videoWidth) return;
    // el video se muestra con object-fit: contain → calcular el rectángulo visible
    const vw = video.videoWidth, vh = video.videoHeight;
    const sc = Math.min(c.width / vw, c.height / vh);
    const ox = (c.width - vw * sc) / 2, oy = (c.height - vh * sc) / 2;
    const k = vw / S.polysW;
    ctx.lineWidth = 4 * dpr;
    ctx.strokeStyle = "#22c55e";
    for (const p of S.polys) {
      ctx.beginPath();
      p.forEach(([x, y], i) => (i ? ctx.lineTo : ctx.moveTo).call(ctx, ox + x * k * sc, oy + y * k * sc));
      ctx.closePath();
      ctx.stroke();
    }
  }

  // ------------------------------------------------------------ fuentes
  function resetCounters() {
    S.qr = 0; S.frames = 0; S.t0 = performance.now(); S.scene = null; S.prevThumb = null;
    S.waiting = null; S.pausedForWorkers = false; S.polys = null; S.gaps = 0; S.lost = 0;
  }

  function useFileUrl(file) {
    if (S.objFile !== file) {
      if (S.objUrl) URL.revokeObjectURL(S.objUrl);
      S.objUrl = URL.createObjectURL(file);
      S.objFile = file;
      video.srcObject = null;
      video.src = S.objUrl;
    }
  }

  function waitEvent(el, name) { return new Promise((res) => el.addEventListener(name, res, { once: true })); }

  /** Lectura rápida: decodifica el archivo sin reproducirlo. Devuelve {ok} (false → usar la reproducción). */
  function readFast(file) {
    if (typeof VideoDecoder === "undefined" || typeof OffscreenCanvas === "undefined") return Promise.resolve({ ok: false });
    return new Promise((res) => {
      let w;
      try { w = new Worker("worker-file.js"); } catch (e) { res({ ok: false }); return; }
      const end = (r) => { w.terminate(); S.fast = null; res(r); };
      S.fast = { stop: () => end({ ok: false, stopped: true }), t: 0, dur: 0, x: 0 };
      const qr0 = S.qr;
      w.onerror = (e) => end({ ok: false, why: e.message });
      w.onmessage = (ev) => {
        const m = ev.data;
        if (m.type === "items") store.postMessage(m, m.items.filter((i) => i.payload).map((i) => i.payload.buffer));
        else if (m.type === "progress") { Object.assign(S.fast, m); S.qr = qr0 + m.qr; S.frames = m.frames; }
        else if (m.type === "end") { if (m.qr) S.qr = qr0 + m.qr; end(m); }
      };
      const metas = {};
      if (S.meta && S.current) metas[S.current] = S.meta;
      w.postMessage({ file, metas });
    });
  }

  async function playWhole(file) {
    useFileUrl(file);
    if (video.readyState < 1) await waitEvent(video, "loadedmetadata");
    video.currentTime = 0;
    if (video.seeking) await waitEvent(video, "seeked");
    S.prevThumb = null; S.scene = null;
    resetTiming(parseFloat($("speed").value) || 1);
    const done = new Promise((res) => {
      S.endResolve = res;
      video.onended = () => endSegment();
      video.onerror = () => { setStatus("El navegador no pudo reproducir " + file.name + " (probá bajarlo en MP4 H.264 o WEBM VP9)."); endSegment(); };
    });
    scheduleFrame();
    await video.play().catch(() => {});
    await done;
  }

  async function readFiles() {
    if (!S.files.length) return;
    S.maxH = parseInt($("maxh").value, 10) || 0;
    S.mode = "file"; S.running = true;
    resetCounters();
    const auto = $("speed").value === "auto";
    updateButtons();
    for (S.fileIdx = 0; S.fileIdx < S.files.length && S.running; S.fileIdx++) {
      const file = S.files[S.fileIdx];
      let r = { ok: false };
      if (auto) {
        setStatus("Leyendo el video a toda velocidad…");
        $("preview-box").hidden = true;
        r = await readFast(file);
        S.lastFast = r;
        await settle();
      }
      if (!S.running) break;
      if (!r.ok) {                       // navegador o video no compatible: reproducirlo, como siempre
        setStatus("Leyendo video…");
        $("preview-box").hidden = false;
        await playWhole(file);
      }
    }
    const wasRunning = S.running;
    if (wasRunning) await settle();
    const sum = S.summary;
    stopAll();
    if (!wasRunning) return;
    store.postMessage({ type: "finalize" });
    setStatus("Video leído completo.");
    if (auto && sum && !sum.done && sum.needCount && sum.meta && !sum.meta.subset &&
        missingWindows(sum).some((w) => w.part <= S.files.length)) await rescanMissing(null);
  }

  /** Tramos del video original (parte, segundo inicial y final) donde están los bloques faltantes. */
  function missingWindows(sum, onlyRange) {
    const meta = sum.meta;
    const list = onlyRange ? [onlyRange] : sum.ranges || [];
    const wins = [];
    for (const r of list) {
      const [a, b] = r.split("-").map(Number);
      const l0 = DV.blockLocation(meta, a), l1 = DV.blockLocation(meta, isNaN(b) ? a : b);
      if (!l0 || !l1) continue;
      wins.push({ part: l0.part, t0: Math.max(0, l0.t - 0.7), t1: l1.t + 0.9 });
    }
    wins.sort((x, y) => x.part - y.part || x.t0 - y.t0);
    const merged = [];
    for (const w of wins) {
      const last = merged[merged.length - 1];
      if (last && last.part === w.part && w.t0 <= last.t1 + 0.5) last.t1 = Math.max(last.t1, w.t1);
      else merged.push({ ...w });
    }
    return merged;
  }

  async function rescanMissing(onlyRange) {
    const sum = S.summary;
    if (!sum || !sum.meta || sum.meta.subset || !S.files.length) return;
    const merged = missingWindows(sum, onlyRange);
    const files = [...S.files];
    S.maxH = parseInt($("maxh").value, 10) || 0;
    S.mode = "rescan"; S.running = true;
    resetCounters();
    $("preview-box").hidden = false;
    updateButtons();
    let skipped = 0;
    for (const w of merged) {
      if (!S.running) break;
      const f = files.length >= w.part ? files[w.part - 1] : null;
      if (!f) { skipped++; continue; }
      setStatus(`Re-escaneando parte ${w.part}, ${DV.humanTime(w.t0)}–${DV.humanTime(w.t1)}…`);
      useFileUrl(f);
      if (video.readyState < 1) await waitEvent(video, "loadedmetadata");
      video.pause();
      video.currentTime = w.t0;
      await waitEvent(video, "seeked");
      S.prevThumb = null; S.scene = null;
      resetTiming(0.5);
      const seg = new Promise((res) => { S.endResolve = res; video.onended = () => endSegment(); });
      S.rescanEnd = w.t1;
      scheduleFrame();
      await video.play().catch(() => {});
      await seg;
    }
    stopAll();
    store.postMessage({ type: "finalize" });
    setStatus(skipped ? `Faltan partes del video: cargá la parte indicada y repetí.` : "Re-escaneo terminado.");
  }

  async function startStream(kind) {
    try {
      if (kind === "cam") {
        const dev = $("cam-select").value;
        const v = dev ? { deviceId: { exact: dev } } : { facingMode: { ideal: "environment" } };
        S.stream = await navigator.mediaDevices.getUserMedia({
          audio: false, video: { ...v, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } } });
        const tr = S.stream.getVideoTracks()[0];
        try {
          const caps = tr.getCapabilities ? tr.getCapabilities() : {};
          if (caps.focusMode && caps.focusMode.includes("continuous"))
            await tr.applyConstraints({ advanced: [{ focusMode: "continuous" }] });
        } catch (e) {}
        listCameras();
      } else {
        S.stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false });
      }
    } catch (e) {
      setStatus((kind === "cam" ? "No pude abrir la cámara: " : "No pude capturar la pantalla: ") + (e.message || e));
      return;
    }
    S.stream.getVideoTracks()[0].addEventListener("ended", stopAll);
    if (S.objUrl) { URL.revokeObjectURL(S.objUrl); S.objUrl = null; S.objFile = null; }
    video.removeAttribute("src");
    video.srcObject = S.stream;
    S.maxH = 0;
    S.mode = kind; S.running = true;
    resetCounters();
    $("preview-box").hidden = false;
    updateButtons();
    await video.play().catch(() => {});
    setStatus(kind === "cam" ? "Cámara activa: apuntá al video QR." : "Capturando la pantalla.");
    scheduleFrame();
  }

  function stopAll() {
    S.running = false;
    S.pausedForWorkers = false;
    S.waiting = null;
    if (S.fast) S.fast.stop();
    try { video.pause(); } catch (e) {}
    if (S.stream) { S.stream.getTracks().forEach((t) => t.stop()); S.stream = null; video.srcObject = null; }
    if (Y.adapter || !$("yt-stage").hidden) closeYouTube();
    endSegment();
    store.postMessage({ type: "flush" });
    updateButtons();
  }

  async function listCameras() {
    try {
      const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
      const sel = $("cam-select"), cur = sel.value;
      sel.innerHTML = '<option value="">Cámara trasera / predeterminada</option>' +
        devs.map((d, i) => `<option value="${d.deviceId}">${d.label || "Cámara " + (i + 1)}</option>`).join("");
      sel.value = cur;
    } catch (e) {}
  }


  // ------------------------------------------------------------ Link de YouTube (sin descargar)
  // Un navegador no puede leer los bytes de un video de YouTube (lo impide la seguridad del sitio).
  // Lo que sí puede: reproducirlo insertado en esta página y capturar su propia pestaña, recortada
  // al reproductor (Chrome/Edge). La página controla el reproductor: velocidad, saltos y re-lecturas.
  const PRUEBA = new URLSearchParams(location.search).get("prueba");   // pruebas automáticas: videos locales
  const Y = { ids: [], part: 0, adapter: null, apiP: null, t: 0, d: 0, cropped: false };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function parseYouTubeIds(text) {
    const out = [];
    for (const raw of String(text).split(/[\s,]+/)) {
      const s = raw.trim();
      if (!s) continue;
      if (/^[A-Za-z0-9_-]{11}$/.test(s)) { out.push(s); continue; }
      try {
        const u = new URL(/^https?:/i.test(s) ? s : "https://" + s);
        const host = u.hostname.replace(/^(www|m|music)\./, "");
        let id = null;
        if (host === "youtu.be") id = u.pathname.split("/")[1];
        else if (/(^|\.)youtube(-nocookie)?\.com$/.test(host)) {
          id = u.searchParams.get("v");
          if (!id) { const m = u.pathname.match(/\/(?:embed|shorts|live|v)\/([A-Za-z0-9_-]{11})/); if (m) id = m[1]; }
        }
        if (id && /^[A-Za-z0-9_-]{11}$/.test(id)) out.push(id);
      } catch (e) {}
    }
    return out;
  }

  function loadYTApi() {
    if (window.YT && window.YT.Player) return Promise.resolve();
    if (!Y.apiP) {
      Y.apiP = new Promise((res, rej) => {
        const prev = window.onYouTubeIframeAPIReady;
        window.onYouTubeIframeAPIReady = () => { try { if (prev) prev(); } catch (e) {} res(); };
        const sc = document.createElement("script");
        sc.src = "https://www.youtube.com/iframe_api";
        sc.async = true;
        sc.onerror = () => { Y.apiP = null; rej(new Error("No pude cargar el reproductor de YouTube (¿sin conexión o bloqueado por una extensión?).")); };
        document.head.appendChild(sc);
      });
    }
    return Y.apiP;
  }

  const YT_ERR = {
    2: "El link no es válido.",
    5: "El reproductor de YouTube falló. Probá recargar la página.",
    100: "El video no existe o es privado. Subilo como «No listado» (los privados no se pueden reproducir fuera de YouTube).",
    101: "El dueño del video no permite reproducirlo fuera de YouTube: activá «Permitir inserción» en YouTube Studio.",
    150: "El dueño del video no permite reproducirlo fuera de YouTube: activá «Permitir inserción» en YouTube Studio.",
    153: "YouTube rechazó el reproductor insertado. Abrí la página desde su dirección https (no como archivo local).",
  };

  class YouTubeAdapter {
    constructor(host) { this.host = host; this.p = null; this.state = -1; this.onErr = null; this.waiters = []; }
    emit(st) { this.state = st; this.waiters = this.waiters.filter((w) => !w(st)); }
    waitState(pred, ms) {
      return new Promise((res) => {
        const timer = setTimeout(() => res(false), ms);
        this.waiters.push((st) => { if (pred(st)) { clearTimeout(timer); res(true); return true; } return false; });
      });
    }
    async load(id) {
      await loadYTApi();
      if (this.p) { this.p.cueVideoById({ videoId: id }); await this.waitState((st) => st === 5, 10000); return; }
      await new Promise((res, rej) => {
        const div = document.createElement("div");
        this.host.replaceChildren(div);
        this.p = new window.YT.Player(div, {
          videoId: id, host: "https://www.youtube-nocookie.com", width: "100%", height: "100%",
          // sin controles ni carteles encima del video (taparían los QR); calidad alta pedida
          playerVars: { autoplay: 0, controls: 0, disablekb: 1, fs: 0, rel: 0, playsinline: 1, iv_load_policy: 3,
                        modestbranding: 1, cc_load_policy: 0, origin: location.origin, vq: "hd1080" },
          events: {
            onReady: () => { try { this.p.mute(); } catch (e) {} res(); },
            onStateChange: (e) => this.emit(e.data),
            onError: (e) => {
              const msg = YT_ERR[e.data] || `Error ${e.data} del reproductor de YouTube.`;
              if (this.onErr) this.onErr(msg);
              rej(new Error(msg));
            },
          },
        });
      });
    }
    play() { this.p.playVideo(); }
    pause() { this.p.pauseVideo(); }
    seek(t) { this.p.seekTo(t, true); }
    setRate(r) { this.p.setPlaybackRate(r); }
    time() { return (this.p && this.p.getCurrentTime()) || 0; }
    duration() { return (this.p && this.p.getDuration()) || 0; }
    playing() { return this.state === 1; }
    ended() { return this.state === 0; }
    destroy() { try { this.p.destroy(); } catch (e) {} this.p = null; this.host.replaceChildren(); }
  }

  class LocalAdapter {      // solo pruebas: ?prueba=parte1.mp4|parte2.mp4 (misma interfaz que YouTube)
    constructor(host, urls) { this.host = host; this.urls = urls; this.v = null; }
    async load(id) {
      if (!this.v) {
        this.v = document.createElement("video");
        this.v.muted = true; this.v.playsInline = true;
        this.host.replaceChildren(this.v);
      }
      this.v.src = this.urls[Number(id)];
      await waitEvent(this.v, "loadeddata");
    }
    play() { this.v.play().catch(() => {}); }
    pause() { this.v.pause(); }
    seek(t) { this.v.currentTime = t; }
    setRate(r) { this.v.playbackRate = r; }
    time() { return this.v ? this.v.currentTime : 0; }
    duration() { return (this.v && this.v.duration) || 0; }
    playing() { return this.v && !this.v.paused && !this.v.ended; }
    ended() { return this.v && this.v.ended; }
    stream() { return this.v.captureStream(30); }
    destroy() { this.host.replaceChildren(); this.v = null; }
  }

  function openYouTube() {
    $("yt-stage").hidden = false;
    document.body.classList.add("yt-open");
    $("yt-hud-text").textContent = "Preparando el reproductor…";
    $("btn-yt-stop2").focus();
  }
  function closeYouTube() {
    if (Y.adapter) { try { Y.adapter.pause(); } catch (e) {} Y.adapter.destroy(); Y.adapter = null; }
    $("yt-stage").hidden = true;
    document.body.classList.remove("yt-open");
    const sink = $("sink");
    sink.srcObject = null;
    video = previewVideo;
  }
  function attachSink(stream) {
    const sink = $("sink");
    sink.srcObject = stream;
    sink.play().catch(() => {});
    video = sink;
  }

  async function ytLoad(i) {
    await Y.adapter.load(Y.ids[i]);
    Y.part = i;
    if (PRUEBA) { const st = Y.adapter.stream(); S.stream = st; attachSink(st); }
    S.prevThumb = null; S.scene = null;
  }

  /** Reproduce [t0, t1) a la velocidad pedida y espera a que termine (o a que se detenga la lectura). */
  async function ytPlaySegment(t0, t1, rate) {
    const a = Y.adapter;
    // Automática: arranca según el video (15 QR distintos/s → 1×, 30 → 0,5×) y baja si esta PC no llega a leerlos
    const auto = rate === "auto";
    const distinct = () => (S.meta ? S.meta.fps / S.meta.rep : 0);
    let metaSeen = !!S.meta, ckT = null, ckQ = 0;
    if (auto) rate = Y.rate || (S.meta && distinct() <= 16 ? 1 : 0.5);
    a.setRate(rate);
    a.seek(Math.max(0, t0));
    S.prevThumb = null; S.scene = null;
    a.play();
    let started = false, lastT = -1, still = 0;
    const t00 = performance.now();
    while (S.running && Y.adapter === a) {
      await sleep(120);
      if (!S.running || Y.adapter !== a) break;
      const t = a.time(), d = a.duration();
      Y.t = t; Y.d = d;
      if (!started) {
        if (a.playing() || t > t0 + 0.05) started = true;
        else if (performance.now() - t00 > 20000) { setStatus("El video de YouTube no arranca (¿conexión lenta?). Probá de nuevo."); break; }
        else continue;
      }
      if (a.ended() || (d && t >= d - 0.05)) break;
      if (t1 !== Infinity && t >= t1) break;
      if (auto && S.meta) {
        if (!metaSeen) { metaSeen = true; if (distinct() <= 16) { rate = 1; a.setRate(rate); } }
        // (los 2 primeros y los 2 últimos segundos son una imagen fija: ahí no se puede medir)
        if (t < t0 + 3 || (d && t > d - 2.5)) ckT = null;
        else if (ckT === null) { ckT = t; ckQ = S.qr; }
        else if (t - ckT > 5) {
          const frac = (S.qr - ckQ) / ((t - ckT) * distinct() * S.expected);
          if (frac < 0.85 && rate > 0.25) { rate = Math.max(0.25, rate / 2); a.setRate(rate); }
          Y.rate = rate; ckT = t; ckQ = S.qr;
        }
      }
      still = Math.abs(t - lastT) < 0.001 ? still + 1 : 0;     // cargando: esperar, pero no para siempre
      lastT = t;
      if (still > 250) { setStatus("YouTube dejó de avanzar (¿se cortó la conexión?)."); break; }
      if (still > 8 && !a.playing() && !a.ended()) a.play();
    }
    try { a.pause(); } catch (e) {}
  }

  /** Espera a que terminen los lectores y llegue el estado actualizado del almacenamiento. */
  async function settle() {
    for (let i = 0; i < 100 && S.idle.length < S.workers.length; i++) await sleep(50);
    const next = new Promise((res) => { pendingStatus.push(res); setTimeout(res, 2500); });
    if (S.current) store.postMessage({ type: "select", fid: S.current });
    await next;
  }
  const pendingStatus = [];

  /** opts.range: re-leer solo ese tramo · opts.rescan: re-leer todo lo que falte (sin pasada completa) */
  async function startYouTube(opts) {
    opts = opts || {};
    const fresh = !opts.range && !opts.rescan;
    const ids = PRUEBA ? PRUEBA.split("|").map((_, i) => String(i)) : (fresh ? parseYouTubeIds($("yt-links").value) : Y.ids);
    if (!ids.length) {
      setStatus("Pegá un link de YouTube válido (youtu.be/… o youtube.com/watch?v=…).");
      $("yt-links").focus();
      return;
    }
    if (!PRUEBA && !(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia)) {
      setStatus("Este navegador no permite capturar la pestaña (en el celular no se puede). Usá Chrome o Edge en una computadora, o la Cámara.");
      return;
    }
    if (S.running) return;
    Y.ids = ids;
    Y.rate = 0;
    openYouTube();
    let stream = null;
    try {
      if (!PRUEBA) {
        // primero, mientras dura el permiso del clic: pedir compartir ESTA pestaña
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: { displaySurface: "browser", frameRate: { ideal: 30, max: 30 } }, audio: false,
          preferCurrentTab: true, selfBrowserSurface: "include", surfaceSwitching: "exclude", monitorTypeSurfaces: "exclude",
        });
      }
      Y.adapter = PRUEBA ? new LocalAdapter($("yt-frame"), PRUEBA.split("|")) : new YouTubeAdapter($("yt-frame"));
      Y.adapter.onErr = (msg) => setStatus(msg);
      const first = opts.range ? Math.max(0, (missingWindows(S.summary, opts.range)[0] || { part: 1 }).part - 1) : 0;
      if (stream) {
        S.stream = stream;
        const tr = stream.getVideoTracks()[0];
        tr.addEventListener("ended", () => {
          if (S.mode === "yt" && S.running) { stopAll(); setStatus("Se dejó de compartir la pestaña: lectura detenida (lo leído quedó guardado)."); }
        });
        await Y.adapter.load(ids[first]);
        Y.part = first;
        Y.cropped = false;
        if (window.CropTarget && tr.cropTo) {     // recortar la captura al reproductor (Chrome/Edge)
          try { await tr.cropTo(await CropTarget.fromElement($("yt-frame"))); Y.cropped = true; } catch (e) {}
        }
        attachSink(stream);
      } else {
        await ytLoad(first);
      }
    } catch (e) {
      if (stream) stream.getTracks().forEach((t) => t.stop());
      S.stream = null;
      closeYouTube();
      setStatus(e && e.name === "NotAllowedError" ? "Hace falta aceptar «compartir esta pestaña» para poder leer el video." :
        (e && e.message) || String(e));
      return;
    }
    S.maxH = 0; S.mode = "yt"; S.running = true;
    resetCounters();
    updateButtons();
    scheduleFrame();
    const rate = parseFloat($("yt-speed").value) || "auto";

    if (fresh) {                                       // 1) pasada completa, parte por parte
      for (let i = 0; i < ids.length && S.running; i++) {
        if (i !== Y.part) await ytLoad(i);
        setStatus(`Leyendo desde YouTube: parte ${i + 1} de ${ids.length}…`);
        await ytPlaySegment(0, Infinity, rate);
      }
    }
    // 2) re-lectura automática de los tramos que falten, más lento (hasta 3 rondas)
    for (let round = 0; round < (opts.range ? 1 : 3) && S.running; round++) {
      await settle();
      const sum = S.summary;
      if (!sum || sum.done || !sum.needCount || !sum.meta || sum.meta.subset) break;
      const wins = missingWindows(sum, opts.range || null);
      if (!wins.length) break;
      const before = sum.got;
      for (const w of wins) {
        if (!S.running) break;
        if (w.part - 1 >= ids.length) continue;
        if (w.part - 1 !== Y.part) await ytLoad(w.part - 1);
        setStatus(`Re-leyendo bloques faltantes: parte ${w.part}, ${DV.humanTime(w.t0)}–${DV.humanTime(w.t1)}…`);
        await ytPlaySegment(w.t0, w.t1, 0.25);
      }
      await settle();
      if (!S.summary || S.summary.got === before) break;      // ya no avanza: no insistir
    }
    if (!S.running) return;                                  // se completó o se detuvo antes
    await settle();
    stopAll();
    store.postMessage({ type: "finalize" });
    const sum = S.summary;
    if (sum && !sum.done && sum.needCount)
      setStatus(`Terminó la lectura desde YouTube. Faltan ${fmt(sum.needCount)} bloques: abajo está el minuto de cada uno y el código de reenvío.`);
    else setStatus("Lectura desde YouTube terminada.");
  }

  // ------------------------------------------------------------ archivos elegidos
  function setFiles(list) {
    S.files = [...list].filter((f) => f.size > 0).sort((a, b) => a.name.localeCompare(b.name, "es", { numeric: true }));
    $("file-list").innerHTML = S.files.map((f) => `<li>${escapeHtml(f.name)} · ${DV.humanBytes(f.size)}</li>`).join("");
    updateButtons();
  }
  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

  $("file-input").addEventListener("change", (e) => setFiles(e.target.files));
  const drop = $("drop");
  ["dragenter", "dragover"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
  drop.addEventListener("drop", (e) => { if (e.dataTransfer && e.dataTransfer.files.length) setFiles(e.dataTransfer.files); });

  // ------------------------------------------------------------ almacenamiento
  const store = new Worker("worker-store.js");
  store.onmessage = (ev) => {
    const m = ev.data;
    if (m.type === "status") { renderStatus(m); while (pendingStatus.length) pendingStatus.shift()(); }
    else if (m.type === "file") onFile(m);
    else if (m.type === "log") setStatus(m.msg);
  };

  function renderStatus(m) {
    const sum = m.summary;
    S.summary = sum;
    if (m.current !== S.current) { S.current = m.current; clearResult(); }
    S.meta = sum ? sum.meta : null;
    S.expected = (S.meta && S.meta.cols) || 1;
    S.layout = DV.fastLayout(S.meta);
    // selector de recepciones
    const sel = $("session-select");
    const opts = (m.list || []).map((s) => {
      const pct = s.total ? Math.floor((100 * s.got) / s.total) : 0;
      return `<option value="${s.fid}">${escapeHtml(s.name || "(sin metadatos aún)")} · ${s.done ? "✅ listo" : pct + " %"} · ${s.fid}</option>`;
    });
    sel.innerHTML = opts.length ? opts.join("") : '<option value="">(todavía no hay ninguna)</option>';
    if (m.current) sel.value = m.current;
    if (!sum) { renderEmpty(); return; }
    $("st-name").textContent = sum.name || "(esperando metadatos…)";
    $("st-size").textContent = sum.size != null ? DV.humanBytes(sum.size) : "—";
    $("st-blocks").textContent = sum.total ? `${fmt(sum.got)} / ${fmt(sum.total)}` : "—";
    $("st-missing").textContent = sum.total ? fmt(sum.missing) : "—";
    $("st-rec").textContent = sum.done ? "—" : fmt(sum.recoverable || 0);
    const pct = sum.total ? (100 * sum.got) / sum.total : 0;
    $("progress").value = pct;
    $("progress").textContent = pct.toFixed(1) + " %";
    drawMap(sum);
    renderMissing(sum);
    $("btn-finalize").disabled = !sum.total || sum.done;
    $("btn-delete").disabled = false;
    if (sum.done && S.downloadFid !== sum.fid) {
      S.downloadFid = sum.fid;
      store.postMessage({ type: "download", fid: sum.fid });
    }
    if (sum.done && S.running && S.mode === "yt") { stopAll(); setStatus("¡Completo! Se terminó de leer desde YouTube."); }
    if (sum.done && S.running && S.mode !== "cam" && S.mode !== "screen") { stopAll(); }
    if (sum.done && S.running && (S.mode === "cam" || S.mode === "screen")) { stopAll(); setStatus("¡Completo! Captura detenida."); }
    if (sum.message && !sum.done && sum.verified === false) setStatus(sum.message);
  }

  function renderEmpty() {
    for (const id of ["st-name", "st-size", "st-blocks", "st-missing", "st-rec"]) $(id).textContent = "—";
    $("progress").value = 0;
    $("missing-box").hidden = true;
    $("btn-finalize").disabled = true;
    $("btn-delete").disabled = true;
    drawMap(null);
  }

  function drawMap(sum) {
    const c = $("map"), ctx = c.getContext("2d");
    const ok = css("--ok"), miss = css("--miss"), rec = css("--rec"), line = css("--line");
    if (!sum || !sum.bins) {
      c.height = 30; ctx.fillStyle = line; ctx.fillRect(0, 0, c.width, c.height);
      c.setAttribute("aria-label", "Mapa de bloques: todavía no hay datos");
      return;
    }
    const bins = sum.bins, B = bins.length;
    // grilla de celdas cuadradas que ocupa ~800×120 px
    const perRow = Math.max(1, Math.min(B, Math.ceil(Math.sqrt((B * c.width) / 120))));
    const rows = Math.ceil(B / perRow);
    const cw = c.width / perRow, ch = cw;
    c.height = Math.max(8, Math.ceil(rows * ch));
    ctx.fillStyle = line;
    ctx.fillRect(0, 0, c.width, c.height);
    const pOk = hexRgb(ok), pMiss = hexRgb(miss);
    for (let b = 0; b < B; b++) {
      const f = bins[b] / 255;
      ctx.fillStyle = sum.recBins && sum.recBins[b] ? rec :
        `rgb(${mix(pMiss[0], pOk[0], f)},${mix(pMiss[1], pOk[1], f)},${mix(pMiss[2], pOk[2], f)})`;
      const x = (b % perRow) * cw, y = Math.floor(b / perRow) * ch;
      ctx.fillRect(x, y, Math.ceil(cw) - (cw > 5 ? 1 : 0), Math.ceil(ch) - (ch > 5 ? 1 : 0));
    }
    c.setAttribute("aria-label", `Mapa de bloques: ${fmt(sum.got)} de ${fmt(sum.total)} recibidos` +
      (sum.missing ? `, faltan ${fmt(sum.missing)}` : ", completo"));
  }
  function hexRgb(h) {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(h) || [0, "80", "80", "80"];
    return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
  }
  function mix(a, b, f) { return Math.round(a + (b - a) * f); }

  function renderMissing(sum) {
    const box = $("missing-box");
    if (!sum || sum.done || !sum.needCount) {
      box.hidden = true;
      if (sum && !sum.done && sum.missing && sum.missing === sum.recoverable)
        setStatus("Lo que falta se reconstruye con la paridad: tocá «Reconstruir / verificar ahora».");
      return;
    }
    box.hidden = false;
    const canSeek = (S.files.length || Y.ids.length) && sum.meta && !sum.meta.subset;
    $("missing-list").innerHTML = (sum.ranges || []).map((r) => {
      const a = parseInt(r, 10);
      const loc = DV.blockLocation(sum.meta, a);
      const where = loc ? ` → parte ${loc.part}, minuto <strong>${DV.humanTime(loc.t)}</strong>` : "";
      const btn = canSeek && loc ? ` <button data-range="${r}">Re-escanear</button>` : "";
      return `<li>Bloques <strong>${r}</strong>${where}${btn}</li>`;
    }).join("") + (sum.rangeCount > (sum.ranges || []).length ? `<li>… y ${fmt(sum.rangeCount - sum.ranges.length)} tramos más</li>` : "");
    $("btn-rescan").hidden = !canSeek;
    $("token").value = sum.token || "(faltan demasiados bloques para un reenvío parcial: volvé a leer el video completo)";
  }

  function clearResult() {
    if (S.downloadUrl) URL.revokeObjectURL(S.downloadUrl);
    S.downloadUrl = null; S.downloadFid = null;
    $("result").hidden = true;
    $("res-empty").hidden = false;
  }

  function onFile(m) {
    if (m.fid !== S.current) return;
    if (S.downloadUrl) URL.revokeObjectURL(S.downloadUrl);
    S.downloadUrl = URL.createObjectURL(m.file);
    const a = $("download");
    a.href = S.downloadUrl;
    a.download = m.name;
    a.textContent = `⬇️ Descargar ${m.name} (${DV.humanBytes(m.file.size)})`;
    $("res-badge").textContent = m.verified ? "✅ Reconstruido y verificado con SHA-256" :
      "⚠️ Reconstruido sin verificar (no llegaron los metadatos)";
    $("res-sha").textContent = m.sha ? "SHA-256: " + m.sha : "";
    $("result").hidden = false;
    $("res-empty").hidden = true;
    setStatus(m.verified ? `¡Listo! ${m.name} reconstruido y verificado.` : `${m.name} reconstruido.`);
  }

  // ------------------------------------------------------------ botones
  function updateButtons() {
    const ready = S.ready > 0;
    $("btn-read").disabled = !ready || S.running || !S.files.length;
    $("btn-stop-file").disabled = !(S.running && (S.mode === "file" || S.mode === "rescan"));
    $("btn-cam").disabled = !ready || S.running;
    $("btn-stop-cam").disabled = !(S.running && S.mode === "cam");
    $("btn-screen").disabled = !ready || S.running || !(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
    $("btn-stop-screen").disabled = !(S.running && S.mode === "screen");
    $("btn-rescan").disabled = S.running;
    $("btn-yt").disabled = !ready || S.running;
    $("btn-stop-yt").disabled = !(S.running && S.mode === "yt");
  }

  $("btn-read").addEventListener("click", readFiles);
  $("btn-stop-file").addEventListener("click", () => { stopAll(); setStatus("Lectura detenida (lo recibido quedó guardado)."); });
  $("btn-cam").addEventListener("click", () => startStream("cam"));
  $("btn-stop-cam").addEventListener("click", () => { stopAll(); setStatus("Cámara detenida."); });
  $("btn-screen").addEventListener("click", () => startStream("screen"));
  $("btn-stop-screen").addEventListener("click", () => { stopAll(); setStatus("Captura detenida."); });
  $("btn-rescan").addEventListener("click", () => (S.files.length ? rescanMissing(null) : startYouTube({ rescan: true })));
  $("missing-list").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-range]");
    if (!b || S.running) return;
    if (S.files.length) rescanMissing(b.dataset.range);
    else startYouTube({ range: b.dataset.range });
  });
  $("btn-yt").addEventListener("click", () => startYouTube());
  const stopYT = () => { if (S.running && S.mode === "yt") { stopAll(); setStatus("Lectura desde YouTube detenida (lo leído quedó guardado)."); } };
  $("btn-stop-yt").addEventListener("click", stopYT);
  $("btn-yt-stop2").addEventListener("click", () => { stopYT(); closeYouTube(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("yt-stage").hidden) { stopYT(); closeYouTube(); } });
  $("btn-finalize").addEventListener("click", () => { setStatus("Reconstruyendo…"); store.postMessage({ type: "finalize" }); });
  $("btn-delete").addEventListener("click", () => {
    if (!S.current) return;
    if (!confirm("¿Borrar esta recepción y sus datos guardados en el navegador?")) return;
    clearResult();
    store.postMessage({ type: "delete", fid: S.current });
  });
  $("session-select").addEventListener("change", (e) => {
    if (e.target.value) { clearResult(); store.postMessage({ type: "select", fid: e.target.value }); }
  });
  $("btn-copy").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText($("token").value); setStatus("Código copiado."); }
    catch (e) { $("token").select(); document.execCommand("copy"); setStatus("Código copiado."); }
  });
  window.addEventListener("resize", drawOverlay);
  window.addEventListener("pagehide", () => store.postMessage({ type: "flush" }));

  // línea de información (no se anuncia: solo visual)
  setInterval(() => {
    if (!S.running) return;
    const el = (performance.now() - S.t0) / 1000;
    const src = S.mode === "yt" ? `YouTube · parte ${Y.part + 1}/${Y.ids.length} · ${DV.humanTime(Y.t)}` :
      S.mode === "file" ? `video ${S.fileIdx + 1}/${S.files.length} · ${DV.humanTime(video.currentTime)}` :
      S.mode === "rescan" ? "re-escaneo" : S.mode === "cam" ? "cámara" : "pantalla";
    if (S.fast) {
      const f = S.fast, left = f.x > 0 ? (f.dur - f.t) / f.x : 0;
      $("reader-info").textContent = `Lectura rápida · video ${S.fileIdx + 1}/${S.files.length} · ${DV.humanTime(f.t)} de ` +
        `${DV.humanTime(f.dur)} · ${f.x.toFixed(1)}× la velocidad del video · restante ≈ ${DV.humanTime(left)}`;
      $("st-qr").textContent = fmt(S.qr);
      return;
    }
    const spd = S.mode === "file" || S.mode === "rescan" ? ` · velocidad ${S.rate.toFixed(2)}×` : "";
    $("reader-info").textContent = `Leyendo ${src} · ${fmt(S.frames)} fotogramas · ${(S.qr / Math.max(el, 0.001)).toFixed(1)} QR/s · ${S.workers.length} lectores${spd}`;
    $("st-qr").textContent = fmt(S.qr);
    if (S.mode === "yt") {
      const sum = S.summary;
      $("yt-hud-text").textContent = `Parte ${Y.part + 1}/${Y.ids.length} · ${DV.humanTime(Y.t)} / ${DV.humanTime(Y.d)}` +
        (sum && sum.total ? ` · ${fmt(sum.got)}/${fmt(sum.total)} bloques` : "") + ` · ${(S.qr / Math.max(el, 0.001)).toFixed(1)} QR/s` +
        " · Esc para detener";
    }
  }, 500);

  // ------------------------------------------------------------ inicio
  if (checkCompat()) {
    startWorkers();
    store.postMessage({ type: "init" });
    if (!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) $("btn-cam").disabled = true;
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }
  updateButtons();
  renderEmpty();
  // para pruebas automáticas
  window.__dv = S;
  window.__dvY = Y;
  window.__dvParse = parseYouTubeIds;
})();
