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
  const video = $("video");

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
  const tabs = ["file", "cam", "screen"];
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
                  rotate: !!rotate, maxH: S.maxH };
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
    S.waiting = null; S.pausedForWorkers = false; S.polys = null; S.gaps = 0;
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
    $("preview-box").hidden = false;
    updateButtons();
    setStatus("Leyendo video…");
    for (S.fileIdx = 0; S.fileIdx < S.files.length && S.running; S.fileIdx++) {
      await playWhole(S.files[S.fileIdx]);
    }
    const wasRunning = S.running;
    stopAll();
    if (wasRunning) {
      store.postMessage({ type: "finalize" });
      setStatus("Video leído completo.");
    }
  }

  async function rescanMissing(onlyRange) {
    const sum = S.summary;
    if (!sum || !sum.meta || sum.meta.subset || !S.files.length) return;
    const meta = sum.meta;
    const list = onlyRange ? [onlyRange] : sum.ranges || [];
    const wins = [];
    for (const r of list) {
      const [a, b] = r.split("-").map(Number);
      const l0 = DV.blockLocation(meta, a), l1 = DV.blockLocation(meta, isNaN(b) ? a : b);
      if (!l0 || !l1) continue;
      wins.push({ part: l0.part, t0: Math.max(0, l0.t - 0.7), t1: l1.t + 0.9 });
    }
    // unir ventanas que se pisan
    wins.sort((x, y) => x.part - y.part || x.t0 - y.t0);
    const merged = [];
    for (const w of wins) {
      const last = merged[merged.length - 1];
      if (last && last.part === w.part && w.t0 <= last.t1 + 0.5) last.t1 = Math.max(last.t1, w.t1);
      else merged.push({ ...w });
    }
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
    try { video.pause(); } catch (e) {}
    if (S.stream) { S.stream.getTracks().forEach((t) => t.stop()); S.stream = null; video.srcObject = null; }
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
    if (m.type === "status") renderStatus(m);
    else if (m.type === "file") onFile(m);
    else if (m.type === "log") setStatus(m.msg);
  };

  function renderStatus(m) {
    const sum = m.summary;
    S.summary = sum;
    if (m.current !== S.current) { S.current = m.current; clearResult(); }
    S.meta = sum ? sum.meta : null;
    S.expected = (S.meta && S.meta.cols) || 1;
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
    const canSeek = S.files.length && sum.meta && !sum.meta.subset;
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
  }

  $("btn-read").addEventListener("click", readFiles);
  $("btn-stop-file").addEventListener("click", () => { stopAll(); setStatus("Lectura detenida (lo recibido quedó guardado)."); });
  $("btn-cam").addEventListener("click", () => startStream("cam"));
  $("btn-stop-cam").addEventListener("click", () => { stopAll(); setStatus("Cámara detenida."); });
  $("btn-screen").addEventListener("click", () => startStream("screen"));
  $("btn-stop-screen").addEventListener("click", () => { stopAll(); setStatus("Captura detenida."); });
  $("btn-rescan").addEventListener("click", () => rescanMissing(null));
  $("missing-list").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-range]");
    if (b && !S.running) rescanMissing(b.dataset.range);
  });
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
    const src = S.mode === "file" ? `video ${S.fileIdx + 1}/${S.files.length} · ${DV.humanTime(video.currentTime)}` :
      S.mode === "rescan" ? "re-escaneo" : S.mode === "cam" ? "cámara" : "pantalla";
    const spd = S.mode === "file" || S.mode === "rescan" ? ` · velocidad ${S.rate.toFixed(2)}×` : "";
    $("reader-info").textContent = `Leyendo ${src} · ${fmt(S.frames)} fotogramas · ${(S.qr / Math.max(el, 0.001)).toFixed(1)} QR/s · ${S.workers.length} lectores${spd}`;
    $("st-qr").textContent = fmt(S.qr);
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
})();
