# 📼 Decodificador de video

Transferí **cualquier archivo** (ZIP, MOV, ISO, binarios…) convirtiéndolo en un **video MP4 de códigos QR**
que sobrevive a la recompresión de YouTube, y reconstruilo **bit a bit, verificado con SHA-256**, desde el
video descargado, una cámara o una captura de pantalla.

- 🖥️ **App para Pinokio** (codifica y decodifica, con panel de control): se instala con un clic.
- 🌐 **Decodificador web**: <https://maxperdomodigiglio.github.io/decodificador-video/> — funciona en
  cualquier navegador, también en el celular, sin instalar nada y sin subir nada a ningún servidor.

---

## 1. Instalar en Pinokio (directo desde GitHub)

1. Abrí Pinokio → **Discover / Descubrir** → **Download from URL / Descargar desde URL**.
2. Pegá: `https://github.com/maxperdomodigiglio/decodificador-video` → descargar.
3. En la app: **Instalar** (1–3 min) → **Iniciar** → **Abrir Decodificador**.
4. Para actualizar más adelante: **Actualizar (desde GitHub)** en el menú de la app.

FFmpeg viene incluido (paquete `imageio-ffmpeg`, con libx264, NVENC, VP9 y AV1). No hace falta instalar nada más.

Sin Pinokio también anda: `python -m venv env`, activar, `pip install -r requirements.txt`, `python app.py`.

### La app tiene 3 pestañas

- **📊 Panel**: resumen (recepciones en curso, archivos reconstruidos, videos generados, espacio libre),
  historial de recepciones con su estado, lista de videos y archivos, y si hay **NVENC** para usar la placa NVIDIA.
- **📤 Codificar a Video QR**: elegí el archivo y el perfil; muestra cuánto va a durar el video antes de generarlo.
- **📥 Decodificar desde Video/Cámara**: videos descargados, cámara o pantalla en vivo, mapa de bloques,
  minuto exacto de los bloques faltantes y código de reenvío parcial.

## 2. Decodificador web (GitHub Pages)

Está en la carpeta `docs/` y se publica sola con GitHub Pages:
<https://maxperdomodigiglio.github.io/decodificador-video/>

- **Link de YouTube** (sin descargar nada): pegás el link (o un link por parte) y el video se reproduce
  dentro de la página, que lo lee capturando su propia pestaña (aceptás “compartir esta pestaña” una vez).
  La página maneja el reproductor: lo lee a la velocidad que aguante la PC (hasta 1×), y al final **vuelve sola a los minutos donde faltan
  bloques** y los relee más lento. Funciona en **Chrome o Edge de computadora** (los celulares no permiten
  capturar la pantalla: ahí se usa la cámara). El video tiene que ser **No listado o Público** y con
  «Permitir inserción» activado (viene activado por defecto).
- **Archivo de video**: elegís el video (o todas sus partes) y lo lee. Si el dispositivo no llega a leer todos
  los fotogramas, el video se pausa o vuelve atrás solo y baja la velocidad: **no se saltea ningún QR**.
- **Cámara** (celular o webcam) y **Pantalla** (captura de una ventana en la compu).
- Lee con **ZXing compilado a WebAssembly** en varios hilos, aplica la misma paridad **Reed-Solomon** y
  verifica el **SHA-256** del archivo completo. Los bloques se guardan en el almacenamiento privado del
  navegador (OPFS): no llenan la RAM y si cerrás la pestaña, seguís después.
- Accesible: navegable con teclado, etiquetas para lectores de pantalla, contraste AA, modo oscuro y diseño
  para celular. Se puede agregar a la pantalla de inicio del celular.

## 3. Estructura del proyecto

```
decodificador-video/
├── pinokio.js        ← menú de Pinokio (Instalar / Iniciar / Abrir / carpetas / Actualizar / Reset)
├── install.js        ← crea el entorno Python 3.11 (carpeta env) e instala requirements.txt
├── start.js          ← lanza app.py y captura la URL de Gradio
├── update.js         ← git pull + actualiza dependencias
├── reset.js          ← borra solo el entorno (no tus archivos)
├── requirements.txt
├── app.py            ← toda la aplicación (panel, codificador, decodificador)
├── icon.png
├── docs/             ← decodificador web (GitHub Pages): index.html, app.js, workers, ZXing WebAssembly
├── salidas/          ← videos QR generados          (no se suben a GitHub)
├── recibidos/        ← archivos reconstruidos       (no se suben a GitHub)
└── sesiones/         ← recepciones en curso         (no se suben a GitHub)
```

## 4. Cómo funciona

```
ARCHIVO ──► SHA-256 total ──► bloques de N bytes ──► Base45 + cabecera ──► QR (procesos paralelos)
                                    │                                         │
                                    └─► paridad Reed-Solomon intercalada      ▼
                                                               fotogramas ──pipe──► FFmpeg ──► MP4
VIDEO ──► FFmpeg (pipe) ──► agrupar fotogramas repetidos ──► zxing-cpp (hilos) ──► sesión en disco
                                                                                    │
                     faltan bloques? ◄── paridad / minuto exacto / video de reenvío ◄┘
                                                                                    ▼
                                                              SHA-256 OK ──► recibidos/archivo
```

Cada QR lleva: `D:<ID>:<índice>:<total>:<hash64 del bloque>:<datos en Base45>`.
Cada pocos segundos aparece un QR de **metadatos** (nombre, tamaño, SHA-256, tamaño de bloque, paridad, layout).

- **Base45 en modo alfanumérico QR** en vez de Base64: ~29 % más datos por QR, sigue siendo texto ASCII seguro.
- **Módulos de 8 px alineados a la grilla 8×8 del códec**: es lo que hace que sobreviva a YouTube
  (cada módulo cae en un bloque liso que la compresión casi no toca). Además el MP4 queda ~9 veces más liviano.
- **Paridad Reed-Solomon (GF(256), Cauchy)**: 20 bloques de paridad cada 200 (10 %). Cada grupo se reconstruye
  con **cualquier** combinación de 200 bloques recibidos: hasta 20 pérdidas por grupo, estén donde estén.
  Con 4 grupos intercalados, una ráfaga de hasta **80 bloques consecutivos** perdidos se recupera sola.
  (En archivos chicos los grupos son más chicos y la ráfaga recuperable también.)
- **Tolerante a duplicados y saltos**: los bloques repetidos se ignoran, el orden no importa, podés pasar el
  video varias veces o varias partes en cualquier orden, y la recepción se guarda en disco (se retoma sola).
- **Memoria**: el archivo nunca se carga entero. Probado: RAM pico ~70 MB al codificar y ~120 MB al leer.

## 5. Configuración recomendada para YouTube

| Perfil | Resolución | FPS | Repet. | QR/fotograma | px/módulo | QR | Bloque | Velocidad útil | 100 MB = |
|---|---|---|---|---|---|---|---|---|---|
| **YouTube 1080p (recomendado)** | 1920×1080 | 30 | 2 | 2 (2×1) | 8 | v23-M | 800 B | ~21 KB/s (74 MB/h) | 1 h 21 min |
| **YouTube 4K (rápido)** | 3840×2160 | 30 | 2 | 6 (3×2) | 8 | v27-M | 1060 B | ~84 KB/s (296 MB/h) | 20 min |
| YouTube 1080p · turbo | 1920×1080 | 30 | 1 | 2 (2×1) | 8 | v23-M | 800 B | ~42 KB/s (149 MB/h) | 40 min |
| YouTube 4K · turbo | 3840×2160 | 30 | 1 | 6 (3×2) | 8 | v27-M | 1060 B | ~168 KB/s (591 MB/h) | 10 min |
| Pantalla → cámara | 1920×1080 | 15 | 3 | 1 | 12 | v16-Q | 280 B | ~1 KB/s | solo archivos chicos |
| Local, sin recompresión | 1920×1080 | 30 | 1 | 2 (2×1) | 5 | v40-L | 2830 B | ~156 KB/s (550 MB/h) | 11 min |

Ejemplo con **1 GB**: perfil 4K → 3 h 27 min de video (1 solo video); perfil 1080p → 13 h 48 min, dividido
automáticamente en 2 videos (YouTube no acepta más de 12 h por video).

**Turbo** pone un QR distinto en cada cuadro: mitad de duración y mitad de trabajo en las dos puntas. A cambio
tolera menos compresión: en las pruebas leyó el 100 % desde 2,5 Mbps (1080p) y 10 Mbps (4K), pero no aguanta una
descarga en 720p. Si faltan bloques, usá el perfil normal.

**Reglas que salen de las pruebas** (recomprimiendo con H.264 y VP9 muy por debajo del bitrate de YouTube):

- **px por módulo: 8 o 16, con "Alinear" activado.** 8 px alineados → 100 % leído incluso a 1 Mbps.
  Con 6 px → 10 %; con 8 px sin alinear → 73 %.
- **Tamaño de bloque: no lo toques.** Sale solo de la versión QR que entra (versión 0 = automática).
- **Repeticiones 2** a 30 fps (15 QR distintos/seg por celda). 3 si querés margen extra.
- **ECC M**. Q/H solo para cámara.
- **4K**: YouTube le da mucho más bitrate a los videos 4K. Con el perfil 4K **descargá en 4K o 1080p**
  (en 720p se lee solo ~54 %). El perfil 1080p aguanta incluso una descarga en 720p.
- **Máx. minutos por video = 690**: YouTube corta a las 12 h; la app divide en partes automáticamente.

### Subir y bajar de YouTube

1. Subí el MP4 como **No listado**. Esperá a que YouTube termine de procesar **HD / 4K**
   (al principio solo existe la versión SD; en videos largos puede tardar horas).
2. **Sin descargar**: abrí el decodificador web en Chrome o Edge y pegá el link en **Link de YouTube**.
   O, si preferís descargarlo, en la mejor calidad con [yt-dlp](https://github.com/yt-dlp/yt-dlp):
   ```
   yt-dlp -f "bv*[height>=1080][vcodec^=vp9]/bv*[height>=1080]/bv*" -o "%(title)s.%(ext)s" URL_DEL_VIDEO
   ```
   (solo video, sin audio; VP9 se decodifica más rápido que AV1, pero los dos funcionan).
3. En la app, **Decodificar → Archivo de video**: pegá la ruta (o rutas, si son varias partes) y tocá **Leer video(s)**.
   O abrí el **decodificador web** en cualquier dispositivo y elegí el video.

### Si faltan bloques

El panel derecho muestra:
- el **minuto exacto** del video original donde están los bloques que faltan (para reescanearlos con la cámara), y
- un **código `QRV:…`**: pegalo en **Codificar → "Reenviar SOLO bloques faltantes"** con el archivo original
  y se genera un video cortito solo con esos bloques. Leelo y la sesión se completa.

## 6. Modo cámara / pantalla en vivo

- **Cámara local**: la webcam de la PC donde corre la app (número 0, 1, …).
- **Pantalla**: captura el monitor (o una región `x, y, ancho, alto`) donde se reproduce el video —
  útil con un video en pantalla completa, una videollamada o un espejo de pantalla del celular.
- **Webcam del navegador**: alternativa más lenta (manda fotogramas comprimidos por el navegador).

La vista en vivo marca en verde cada QR leído; el mapa de bloques se va pintando y la captura se detiene sola
cuando el archivo está completo y verificado.

## 7. Velocidad en PC lentas o sin placa de video

Medido en una máquina de 2 núcleos, sin placa, con 1 MB en el perfil 1080p (50 s de video):

| | Antes | Ahora | Ahora, Turbo |
|---|---|---|---|
| Codificar (app) | 26,4 s | 12,0 s | 8,7 s |
| Leer (app) | 9,2 s | 4,6 s | 3,0 s |
| Leer un archivo (web) | 75 s | 10 s | — |
| Leer un link de YouTube (web, simulado) | 95 s | 50 s | — |

- **1 píxel por punto**: como cada punto del QR mide 8 px exactos, los cuadros se arman y se leen reducidos 64
  veces, sin buscar los códigos en la imagen. Si algún bloque no se puede leer así, ese tramo se relee con el
  lector completo.
- **Codificador «Automático»**: prueba en la PC los que haya (NVIDIA, Intel, AMD, Mac o procesador) y usa el más
  rápido que se lea bien. Al leer, también prueba si conviene que la gráfica descomprima el video.
- **Compresión previa**: si el archivo se achica (documentos, planillas, código, imágenes sin comprimir), viaja
  comprimido y se descomprime solo. ZIP, fotos y videos no cambian.
- **Web**: los archivos se decodifican con WebCodecs, sin reproducirlos. Si el navegador no lo soporta, los reproduce.

## 8. Variables opcionales

- `DV_DATA=D:\Decodificador` → guarda salidas/recibidos/sesiones en otro disco.
- `DV_FFMPEG=C:\ffmpeg\bin\ffmpeg.exe` → usar otro FFmpeg.
- `python app.py --port 7870 --host 0.0.0.0` → puerto fijo / acceso desde la red local.

## 9. Licencias

Código del proyecto: MIT. El decodificador web incluye zxing-wasm (MIT, basado en zxing-cpp, Apache-2.0)
hash-wasm (MIT) y Mediabunny (MPL-2.0); ver `docs/vendor/LICENCIAS.txt`.
