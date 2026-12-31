#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
Decodificador de video — Transferencia de archivos mediante video de códigos QR
=================================================================

Convierte CUALQUIER archivo en un video MP4 hecho de códigos QR (apto para subir
a YouTube) y lo reconstruye bit a bit desde ese video, desde una cámara o desde
una captura de pantalla.

FORMATO DE CADA QR (todo cabe en el "modo alfanumérico" del estándar QR:
0-9, A-Z, espacio y $ % * + - . / : → 5,5 bits por carácter)

    Metadatos : M:<FID>:<base45(JSON con nombre, tamaño, SHA-256, layout...)>
    Datos     : D:<FID>:<índice>:<total>:<hash16>:<base45(bloque)>
    Paridad   : P:<FID>:<grupo>:<fila>:<hash16>:<base45(fila Reed-Solomon del grupo)>

    FID    = 8 hex del SHA-256 de (SHA-256 del archivo + tamaño de bloque).
    hash16 = primeros 16 hex (64 bits) del SHA-256 del bloque. Detecta cualquier
             bloque corrupto; el archivo completo se verifica con el SHA-256 total.

¿Por qué Base45 y no Base64?  Base64 obliga al QR a usar el modo "byte"
(8 bits por carácter → 75 % de eficiencia). Base45 usa el modo alfanumérico
(16 bits en 16,5 → 97 %). Resultado: ~29 % más datos por QR, con el mismo
texto ASCII seguro que pediste. La conversión está vectorizada con numpy.

PARIDAD REED-SOLOMON: por cada grupo de k bloques (≤200) se agregan m = k/N bloques
de paridad (código de borrado MDS en GF(256), matriz de Cauchy). Cualquier combinación
de hasta m bloques perdidos del grupo se reconstruye sin reescanear; con I grupos
intercalados, también ráfagas de hasta I·m bloques consecutivos (fotogramas tirados).

ALINEACIÓN: cada módulo QR mide 8 px y arranca en múltiplo de 8 → cae justo en un
bloque 8×8 del códec, que la recompresión casi no degrada (clave para YouTube).

MEMORIA: el archivo se lee por bloques (generador), los QR se generan en
procesos paralelos con una ventana acotada, y los fotogramas viajan por un pipe
directo a FFmpeg. En la recepción, cada bloque se escribe directo en disco en su
posición; en RAM solo vive un mapa de 1 byte por bloque.
"""

import os
import re
import sys
import zlib
import json
import math
import time
import shutil
import hashlib
import argparse
import threading
import subprocess
import traceback
from collections import deque
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from dataclasses import dataclass, replace
from datetime import datetime
from pathlib import Path

import numpy as np
import cv2

try:
    import zxingcpp  # lector (y generador) de QR en C++: rápido y libera el GIL
except Exception:  # pragma: no cover
    zxingcpp = None

from regulador import Regulador  # frena si la placa o el procesador se acercan al límite (que la PC no se apague)

try:
    import segno  # generador de QR en Python puro (respaldo)
except Exception:  # pragma: no cover
    segno = None

# --------------------------------------------------------------------------------------
# Rutas y constantes
# --------------------------------------------------------------------------------------
APP_DIR = Path(__file__).resolve().parent
DATA_DIR = Path((os.environ.get("DV_DATA") or os.environ.get("QRVAULT_DATA")) or APP_DIR).resolve()   # movible a otro disco con esta variable
OUT_DIR = DATA_DIR / "salidas"        # videos generados
SESS_DIR = DATA_DIR / "sesiones"      # recepciones en curso (reanudables)
RECV_DIR = DATA_DIR / "recibidos"     # archivos reconstruidos y verificados
TMP_DIR = DATA_DIR / "tmp"              # copia comprimida mientras se genera el video (se borra sola)
for _d in (OUT_DIR, SESS_DIR, RECV_DIR):
    _d.mkdir(parents=True, exist_ok=True)

FORMAT_VERSION = 1
IS_WINDOWS = os.name == "nt"
NO_WINDOW = subprocess.CREATE_NO_WINDOW if IS_WINDOWS else 0
CPU = os.cpu_count() or 2

# Capacidad alfanumérica de cada versión QR (1..40) por nivel de corrección.
# (Tabla del estándar ISO/IEC 18004, verificada con segno.)
QR_ALNUM_CAPACITY = {
    "L": [25, 47, 77, 114, 154, 195, 224, 279, 335, 395, 468, 535, 619, 667, 758, 854, 938, 1046, 1153, 1249,
          1352, 1460, 1588, 1704, 1853, 1990, 2132, 2223, 2369, 2520, 2677, 2840, 3009, 3183, 3351, 3537, 3729,
          3927, 4087, 4296],
    "M": [20, 38, 61, 90, 122, 154, 178, 221, 262, 311, 366, 419, 483, 528, 600, 656, 734, 816, 909, 970,
          1035, 1134, 1248, 1326, 1451, 1542, 1637, 1732, 1839, 1994, 2113, 2238, 2369, 2506, 2632, 2780, 2894,
          3054, 3220, 3391],
    "Q": [16, 29, 47, 67, 87, 108, 125, 157, 189, 221, 259, 296, 352, 376, 426, 470, 531, 574, 644, 702,
          742, 823, 890, 963, 1041, 1094, 1172, 1263, 1322, 1429, 1499, 1618, 1700, 1787, 1867, 1966, 2071,
          2181, 2298, 2420],
    "H": [10, 20, 35, 50, 64, 84, 93, 122, 143, 174, 200, 227, 259, 283, 321, 365, 408, 452, 493, 557,
          587, 640, 672, 744, 779, 864, 910, 958, 1016, 1080, 1150, 1226, 1307, 1394, 1431, 1530, 1591,
          1658, 1774, 1852],
}

# Perfiles listos para usar (todos editables en "Ajustes avanzados").
#   Calibrados recomprimiendo con H.264/VP9 muy por debajo del bitrate de YouTube:
#   módulos de 8 px alineados a la grilla 8×8 del códec → 100 % leído incluso a 1 Mbps en 1080p.
PROFILES = {
    "YouTube 1080p · robusto (recomendado)": dict(
        res="1920x1080", fps=30, rep=2, grid="2 (2×1)", mp=8, version=0, ecc="M", quiet=4, parity=10, crf=16,
        max_min=690),
    "YouTube 4K · rápido (subí en 4K)": dict(
        res="3840x2160", fps=30, rep=2, grid="6 (3×2)", mp=8, version=0, ecc="M", quiet=4, parity=10, crf=16,
        max_min=690),
    "YouTube 1080p · turbo (mitad de duración)": dict(
        res="1920x1080", fps=30, rep=1, grid="2 (2×1)", mp=8, version=0, ecc="M", quiet=4, parity=10, crf=16,
        max_min=690),
    "YouTube 4K · turbo (mitad de duración)": dict(
        res="3840x2160", fps=30, rep=1, grid="6 (3×2)", mp=8, version=0, ecc="M", quiet=4, parity=10, crf=16,
        max_min=690),
    "Pantalla → cámara (muy robusto, lento)": dict(
        res="1920x1080", fps=15, rep=3, grid="1 (1×1)", mp=12, version=0, ecc="Q", quiet=4, parity=5, crf=16,
        max_min=0),
    "Local sin recompresión (máxima densidad)": dict(
        res="1920x1080", fps=30, rep=1, grid="2 (2×1)", mp=5, version=0, ecc="L", quiet=4, parity=20, crf=10,
        max_min=0),
}
DEFAULT_PROFILE = "YouTube 1080p · robusto (recomendado)"
RESOLUTIONS = {"1920x1080 (1080p)": (1920, 1080), "2560x1440 (1440p)": (2560, 1440), "3840x2160 (4K)": (3840, 2160)}
GRIDS = {"1 (1×1)": (1, 1), "2 (2×1)": (2, 1), "4 (2×2)": (2, 2), "6 (3×2)": (3, 2)}


def _res_label(short):
    for k in RESOLUTIONS:
        if k.startswith(short):
            return k
    return list(RESOLUTIONS)[0]


# --------------------------------------------------------------------------------------
# FFmpeg
# --------------------------------------------------------------------------------------
_FFMPEG = None


def ffmpeg_exe():
    """Busca FFmpeg: variable DV_FFMPEG > binario de imageio-ffmpeg > PATH."""
    global _FFMPEG
    if _FFMPEG:
        return _FFMPEG
    cand = os.environ.get("DV_FFMPEG") or os.environ.get("QRVAULT_FFMPEG")
    if not cand:
        try:
            import imageio_ffmpeg
            cand = imageio_ffmpeg.get_ffmpeg_exe()
        except Exception:
            cand = None
    if not cand:
        cand = shutil.which("ffmpeg")
    if not cand:
        raise RuntimeError("No encontré FFmpeg. Instalá 'imageio-ffmpeg' (requirements.txt) o agregá ffmpeg al PATH.")
    _FFMPEG = cand
    return cand


_FF_MAJOR = None


def ffmpeg_major():
    global _FF_MAJOR
    if _FF_MAJOR is None:
        try:
            out = subprocess.run([ffmpeg_exe(), "-version"], capture_output=True, text=True,
                                 creationflags=NO_WINDOW).stdout
            m = re.search(r"ffmpeg version [nN]?(\d+)", out)
            _FF_MAJOR = int(m.group(1)) if m else 6
        except Exception:
            _FF_MAJOR = 6
    return _FF_MAJOR


# --------------------------------------------------------------------------------------
# Base45 vectorizado (RFC 9285) — alfabeto 100 % compatible con el modo alfanumérico QR
# --------------------------------------------------------------------------------------
B45_ALPHABET = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:"
_B45_ENC = np.frombuffer(B45_ALPHABET, dtype=np.uint8)
_B45_DEC = np.full(256, 255, dtype=np.uint8)
_B45_DEC[_B45_ENC] = np.arange(45, dtype=np.uint8)


def b45encode(data: bytes) -> str:
    a = np.frombuffer(data, dtype=np.uint8)
    n2 = (len(a) // 2) * 2
    x = a[:n2].reshape(-1, 2).astype(np.uint32)
    x = x[:, 0] * 256 + x[:, 1]
    c = x % 45
    x = x // 45
    d = x % 45
    e = x // 45
    out = np.stack([c, d, e], axis=1).ravel()
    if len(a) % 2:
        v = int(a[-1])
        out = np.concatenate([out, np.array([v % 45, v // 45], dtype=np.uint32)])
    return _B45_ENC[out].tobytes().decode("ascii")


def b45decode(s: str) -> bytes:
    v = _B45_DEC[np.frombuffer(s.encode("ascii"), dtype=np.uint8)]
    if (v == 255).any():
        raise ValueError("carácter fuera de Base45")
    rem = len(v) % 3
    if rem == 1:
        raise ValueError("longitud Base45 inválida")
    t = v[: len(v) - rem].reshape(-1, 3).astype(np.uint32)
    x = t[:, 0] + t[:, 1] * 45 + t[:, 2] * 2025
    if (x > 0xFFFF).any():
        raise ValueError("valor Base45 fuera de rango")
    out = np.empty(len(x) * 2 + (1 if rem else 0), dtype=np.uint8)
    out[0:len(x) * 2:2] = (x >> 8).astype(np.uint8)
    out[1:len(x) * 2:2] = (x & 0xFF).astype(np.uint8)
    if rem == 2:
        y = int(v[-2]) + int(v[-1]) * 45
        if y > 255:
            raise ValueError("valor Base45 fuera de rango")
        out[-1] = y
    return out.tobytes()


def b45_len(n: int) -> int:
    return (n // 2) * 3 + (2 if n % 2 else 0)


# --------------------------------------------------------------------------------------
# Formato de los QR
# --------------------------------------------------------------------------------------
def chunk_hash(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()[:16].upper()


def make_fid(file_sha_hex: str, cb: int) -> str:
    return hashlib.sha256(f"{file_sha_hex}:{cb}".encode()).hexdigest()[:8].upper()


def data_text(fid, idx, total, payload):
    return f"D:{fid}:{idx}:{total}:{chunk_hash(payload)}:{b45encode(payload)}"


def parity_text(fid, g, j, payload):
    return f"P:{fid}:{g}:{j}:{chunk_hash(payload)}:{b45encode(payload)}"


# --------------------------------------------------------------------------------------
# Paridad Reed-Solomon (código de borrado MDS sobre GF(256), matriz de Cauchy)
# --------------------------------------------------------------------------------------
# Los bloques se agrupan de a k (≤200). Cada grupo lleva m = k/N bloques de paridad y se
# recupera con CUALQUIER combinación de k bloques recibidos: si se pierden hasta m bloques
# del grupo (estén donde estén), se reconstruyen. Además se INTERCALAN I grupos: el bloque i
# de una ventana de I·k va al grupo i mod I, así una ráfaga de hasta I·m bloques consecutivos
# perdidos (fotogramas tirados, salto de la cámara) reparte a lo sumo m pérdidas por grupo.
RS_KMAX, RS_MMAX = 200, 56          # k + m ≤ 256 (tamaño del cuerpo GF(256))


def _gf_tables():
    exp = np.zeros(512, np.int64)
    log = np.zeros(256, np.int64)
    x = 1
    for i in range(255):
        exp[i] = x
        log[x] = i
        x <<= 1
        if x & 0x100:
            x ^= 0x11D
    exp[255:510] = exp[0:255]
    mul = np.zeros((256, 256), np.uint8)
    la = log[1:]
    mul[1:, 1:] = exp[la[:, None] + la[None, :]]
    inv = np.zeros(256, np.uint8)
    inv[1:] = exp[(255 - log[1:]) % 255]
    return mul, inv


GF_MUL, GF_INV = _gf_tables()
# Cauchy: C[j, t] = 1 / (x_j + y_t), x_j = j, y_t = RS_MMAX + t → toda submatriz cuadrada es invertible
RS_C = GF_INV[np.arange(RS_MMAX)[:, None] ^ (RS_MMAX + np.arange(RS_KMAX))[None, :]]


def gf_mat_inv(A):
    """Inversa de una matriz cuadrada en GF(256) (Gauss-Jordan, filas vectorizadas)."""
    n = A.shape[0]
    M = np.concatenate([A.astype(np.uint8), np.eye(n, dtype=np.uint8)], axis=1)
    for col in range(n):
        piv = col + int(np.flatnonzero(M[col:, col])[0])
        if piv != col:
            M[[col, piv]] = M[[piv, col]]
        M[col] = GF_MUL[GF_INV[M[col, col]]][M[col]]
        for r in np.flatnonzero(M[:, col]):
            if r != col:
                M[r] ^= GF_MUL[M[r, col]][M[col]]
    return M[:, n:]


def rs_params(total, N, I):
    """(k, m, I) para 'total' bloques con 1 de paridad cada N y profundidad de intercalado I."""
    if not N or total < 2:
        return None
    N = max(4, int(N))
    I = max(1, min(int(I or 1), total))
    k = max(1, min(RS_KMAX, math.ceil(total / I)))
    m = max(1, min(RS_MMAX, math.ceil(k / N)))
    return {"k": k, "m": m, "I": I, "N": N}


def rs_group_shape(rs, total, g):
    """Para el grupo g: (primer bloque, paso, k_g, m_g)."""
    k, m, I, N = rs["k"], rs["m"], rs["I"], rs["N"]
    W = I * k
    w, d = divmod(g, I)
    R = min(W, total - w * W)                 # bloques en esta ventana
    k_g = max(0, math.ceil((R - d) / I))
    m_g = min(m, max(1, math.ceil(k_g / N))) if k_g else 0
    return w * W + d, I, k_g, m_g


def rs_group_count(rs, total):
    W = rs["I"] * rs["k"]
    full, R = divmod(total, W)
    return full * rs["I"] + min(rs["I"], R)


def rs_group_of(rs, idx):
    W = rs["I"] * rs["k"]
    return (idx // W) * rs["I"] + (idx % W) % rs["I"]


def rs_total_parity(rs, total):
    W = rs["I"] * rs["k"]
    full = total // W
    n = full * rs["I"] * rs["m"]
    for g in range(full * rs["I"], rs_group_count(rs, total)):   # solo la última ventana es parcial
        n += rs_group_shape(rs, total, g)[3]
    return n


def rs_desc(rs):
    return (f"{rs['m']} cada {rs['k']} bloques, ×{rs['I']} intercalado "
            f"(recupera {rs['m']} pérdidas por grupo o ráfagas de {rs['I'] * rs['m']})")


def meta_text(fid, meta: dict):
    raw = json.dumps(meta, ensure_ascii=True, separators=(",", ":")).encode("ascii")
    return f"M:{fid}:{b45encode(raw)}"


def parse_qr_text(text: str):
    """Devuelve una tupla normalizada o None si el QR no es nuestro / está corrupto.
       ('M', fid, meta) | ('D', fid, idx, total, payload) | ('P', fid, grupo, fila, payload) | ('X', fid)"""
    if not text or len(text) < 11 or text[1] != ":":
        return None
    kind = text[0]
    try:
        if kind == "M":
            _, fid, body = text.split(":", 2)
            meta = json.loads(b45decode(body).decode("ascii"))
            return ("M", fid, meta)
        if kind in "DP":
            parts = text.split(":", 5)
            if len(parts) != 6:
                return None
            _, fid, a, b, h, body = parts
            payload = b45decode(body)
            if chunk_hash(payload) != h:
                return ("X", fid)   # QR leído pero bloque corrupto
            return (kind, fid, int(a), int(b), payload)
    except Exception:
        return None
    return None


def total_digits(n):
    return len(str(max(1, int(n))))


def header_len(digits):
    # "D:" + FID(8) + ":" + idx + ":" + total + ":" + hash(16) + ":"  (+6 de margen para "G.D" en paridad)
    return 36 + 2 * digits


def chunk_bytes_for(version, ecc, file_size):
    """Bytes útiles por QR para una versión/ECC dada (deja lugar para la cabecera)."""
    cap = QR_ALNUM_CAPACITY[ecc][version - 1]
    d = total_digits(math.ceil(file_size / max(2, (cap - 50) // 3 * 2)))
    for _ in range(3):
        cb = ((cap - header_len(d)) // 3) * 2
        if cb <= 0:
            return 0
        d2 = total_digits(math.ceil(file_size / cb))
        if d2 <= d:
            return cb
        d = d2
    return ((cap - header_len(d)) // 3) * 2


def min_version_for_chunk(cb, ecc, total):
    need = header_len(total_digits(total)) + b45_len(cb)
    for v in range(1, 41):
        if QR_ALNUM_CAPACITY[ecc][v - 1] >= need:
            return v
    return None


def parse_ranges(s: str):
    """'0-10,15,20-22' → lista ordenada de índices."""
    out = set()
    for part in re.split(r"[,\s;]+", s.strip()):
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            a, b = int(a), int(b)
            if b < a:
                a, b = b, a
            out.update(range(a, b + 1))
        else:
            out.add(int(part))
    return sorted(out)


def format_ranges(indices):
    idx = np.asarray(indices, dtype=np.int64)
    if idx.size == 0:
        return ""
    breaks = np.where(np.diff(idx) != 1)[0]
    starts = np.concatenate([[idx[0]], idx[breaks + 1]])
    ends = np.concatenate([idx[breaks], [idx[-1]]])
    return ",".join(f"{a}" if a == b else f"{a}-{b}" for a, b in zip(starts, ends))


def human_bytes(n):
    n = float(n)
    for u in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or u == "TB":
            return f"{n:.1f} {u}" if u != "B" else f"{int(n)} B"
        n /= 1024


def human_time(s):
    s = int(round(s))
    h, r = divmod(s, 3600)
    m, s = divmod(r, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m:02d}:{s:02d}"


# --------------------------------------------------------------------------------------
# Generación de QR (se ejecuta en procesos paralelos)
# --------------------------------------------------------------------------------------
_ZX_CAN_WRITE = bool(zxingcpp) and hasattr(zxingcpp, "create_barcode") and hasattr(zxingcpp, "write_barcode_to_image")


def make_qr_matrix(text, ecc, version=None):
    """Matriz QR sin zona blanca: uint8, 0 = negro, 255 = blanco, 1 píxel por módulo."""
    if _ZX_CAN_WRITE:
        try:
            kw = {"ec_level": ecc}
            if version:
                kw["version"] = int(version)
            bc = zxingcpp.create_barcode(text, zxingcpp.BarcodeFormat.QRCode, **kw)
            img = np.array(zxingcpp.write_barcode_to_image(bc, scale=1, add_quiet_zones=False), dtype=np.uint8)
            if img.ndim == 3:
                img = img[..., 0]
            if not version or img.shape[0] == 17 + 4 * int(version):
                return np.ascontiguousarray(img)
        except Exception:
            pass
    if segno is None:
        raise RuntimeError("No hay generador de QR disponible (instalá zxing-cpp o segno).")
    q = segno.make_qr(text, error=ecc.lower(), version=version, boost_error=False)
    m = np.array([list(r) for r in q.matrix], dtype=np.uint8)
    return np.where(m & 1, 0, 255).astype(np.uint8)


def _worker_build(items, ecc, version, meta_ecc):
    """Worker: arma el texto de cada QR y genera su matriz."""
    out = []
    for it in items:
        if it is None:
            out.append(None)
        elif it[0] == "M":
            out.append(make_qr_matrix(it[1], meta_ecc, None))
        elif it[0] == "D":
            _, fid, idx, total, payload = it
            out.append(make_qr_matrix(data_text(fid, idx, total, payload), ecc, version))
        else:  # "P"
            _, fid, g, j, payload = it
            out.append(make_qr_matrix(parity_text(fid, g, j, payload), ecc, version))
    return out


# --------------------------------------------------------------------------------------
# Planificación del video
# --------------------------------------------------------------------------------------
@dataclass
class EncodeSettings:
    width: int = 1920
    height: int = 1080
    fps: int = 30
    rep: int = 3
    cols: int = 2               # grilla de QR por fotograma: columnas × filas
    rows: int = 1
    module_px: int = 8          # píxeles por módulo (8 = 1 módulo por bloque de compresión 8×8)
    align: bool = True          # alinear módulos a la grilla de 8 px del códec
    version: int = 0            # 0 = automática (la más densa que entra en la celda)
    ecc: str = "M"
    quiet: int = 4
    parity: int = 10
    interleave: int = 4         # I: grupos Reed-Solomon intercalados (ráfaga recuperable = I × m bloques)
    crf: int = 16
    preset: str = "turbo"
    codec: str = "libx264"
    max_min: float = 0
    lead_s: float = 2.0
    meta_every_s: float = 5.0
    workers: int = max(1, CPU - 1)
    compress: bool = False      # comprimir (gzip) antes de codificar, si el archivo se achica


@dataclass
class Plan:
    size: int
    cb: int
    total: int
    version: int
    ecc: str
    rs: dict          # parámetros Reed-Solomon {k, m, I, N} o None
    n_parity: int
    n_content: int
    per_frame: int
    K: int
    lead: int
    distinct_frames: int
    fpp: int
    parts: int
    duration_s: float
    module_px: int
    rate_Bps: float


def fit_version(s: EncodeSettings):
    """Versión QR más alta que entra en una celda de la grilla con el tamaño de módulo elegido."""
    cell = min(s.width // s.cols, s.height // s.rows)
    modules = cell // max(1, int(s.module_px)) - 2 * int(s.quiet)
    return min(40, (modules - 17) // 4) if modules >= 21 else 0


def make_plan(size, s: EncodeSettings, forced_cb=None, subset_count=None) -> Plan:
    ecc = s.ecc
    vmax = fit_version(s)
    if vmax < 1:
        raise ValueError(f"Con módulos de {s.module_px} px y {s.cols}×{s.rows} QR por fotograma no entra ni un QR "
                         f"versión 1 en {s.width}x{s.height}. Bajá los px por módulo o usá menos QR por fotograma.")
    if s.version and int(s.version) > vmax:
        raise ValueError(f"La versión {s.version} no entra con módulos de {s.module_px} px; el máximo es {vmax} "
                         f"(o poné versión 0 = automática).")
    if forced_cb:
        cb = int(forced_cb)
        total = max(1, math.ceil(size / cb))
        version = min_version_for_chunk(cb, ecc, total)
        if version is None or version > vmax:
            raise ValueError(f"Los bloques de {cb} B del video original no entran en un QR versión ≤{vmax} con "
                             f"ECC {ecc} y módulos de {s.module_px} px. Usá los mismos ajustes que el video original.")
        # Se usa la versión del perfil si es mayor (mismo aspecto que el video original)
        version = max(version, int(s.version or vmax))
    else:
        version = int(s.version or vmax)
        cb = chunk_bytes_for(version, ecc, size)
        if cb < 16:
            raise ValueError("Versión QR demasiado chica para este nivel de corrección. Bajá los px por módulo.")
        total = max(1, math.ceil(size / cb))
    rs = rs_params(total, s.parity, s.interleave) if subset_count is None else None
    n_par = rs_total_parity(rs, total) if rs else 0
    n_data = subset_count if subset_count is not None else total
    n_content = n_data + n_par
    per_frame = int(s.cols) * int(s.rows)
    per_distinct = s.fps / s.rep
    K = max(8, int(round(s.meta_every_s * per_distinct * per_frame)))
    lead = max(1, int(round(s.lead_s * per_distinct)))
    metas = 1 + (n_content - 1) // (K - 1) + 1 if n_content else 2
    item_frames = math.ceil((n_content + metas) / per_frame)
    distinct = 2 * lead + item_frames
    fpp = int(s.max_min * 60 * per_distinct) if s.max_min and s.max_min > 0 else 0
    parts = math.ceil(distinct / fpp) if fpp else 1
    duration = distinct * s.rep / s.fps
    rate = n_data * cb / duration if duration else 0
    return Plan(size, cb, total, version, ecc, rs, n_par, n_content, per_frame, K, lead, distinct, fpp, parts,
                duration, int(s.module_px), rate)


def block_location(meta, idx):
    """Parte del video y segundo exacto donde aparece el bloque 'idx' (video completo)."""
    try:
        if meta.get("subset"):
            return None
        rs, K, cols, L = meta.get("rs"), meta["K"], meta["cols"], meta["lead"]
        # cada ventana completa de I·k bloques va seguida de sus I·m bloques de paridad
        j = idx + ((idx // (rs["I"] * rs["k"])) * rs["I"] * rs["m"] if rs else 0)
        p = j + j // (K - 1) + 1
        f = L + p // cols
        fpp = meta.get("fpp") or 0
        part = f // fpp if fpp else 0
        f_in = f - part * fpp
        return part + 1, f_in * meta["rep"] / meta["fps"]
    except Exception:
        return None


# --------------------------------------------------------------------------------------
# Geometría: dónde cae cada QR (la comparten el codificador y el lector rápido)
# --------------------------------------------------------------------------------------
def align_step(W, H, mp, align=True):
    """Múltiplo de píxeles en el que arranca cada QR. Si el módulo divide justo la imagen se usa el propio módulo
    (8 px = bloque del códec); así la imagen se puede armar y leer con 1 píxel por módulo."""
    if not align:
        return 1
    return mp if W % mp == 0 and H % mp == 0 else 8


def cell_origins(W, H, cols, rows, size, step):
    """Esquina superior izquierda de cada QR de 'size' px, en orden de lectura."""
    cw, ch = W // cols, H // rows
    out = []
    for r in range(rows):
        for c in range(cols):
            x, y = c * cw + (cw - size) // 2, r * ch + (ch - size) // 2
            out.append((x - x % step, y - y % step))
    return out


def fast_layout(meta):
    """Con los metadatos del video: tamaño reducido (1 píxel por módulo) y posición de cada QR.
    None si la geometría no lo permite (se usa el lector completo)."""
    try:
        cols, rows = meta["grid"]
        mp, ver = int(meta["mp"]), int(meta["ver"])
        n = 17 + 4 * ver
        if meta.get("W"):
            sizes = [(int(meta["W"]), int(meta["H"]), int(meta.get("st", 8)))]
        else:     # videos de versiones anteriores: no guardaban la resolución; se deduce de la versión del QR
            sizes = [(W, H, 8) for W, H in RESOLUTIONS.values()
                     if fit_version(EncodeSettings(width=W, height=H, cols=cols, rows=rows, module_px=mp)) == ver]
        for W, H, step in sizes:
            org = cell_origins(W, H, cols, rows, n * mp, step)
            g = math.gcd(mp, W, H, *[v for xy in org for v in xy])
            if g < 3:
                continue
            return {"w": W // g, "h": H // g, "k": mp // g, "n": n, "cells": [(x // g, y // g) for x, y in org]}
    except Exception:
        pass
    return None


# --------------------------------------------------------------------------------------
# Elección automática del codificador y del decodificador de video
# --------------------------------------------------------------------------------------
# x264 "turbo": lo más rápido de x264, pero con transformada 8×8 y CABAC (cada módulo es un bloque 8×8 liso):
# ~2,5 veces más rápido que "veryfast" con un archivo apenas más grande.
X264_TURBO = ["-preset", "ultrafast", "-x264-params", "8x8dct=1:cabac=1"]


def codec_args(codec, crf, preset="turbo"):
    q = str(int(crf))
    if codec == "h264_nvenc":
        return ["-c:v", codec, "-preset", "p2", "-rc", "constqp", "-qp", q, "-profile:v", "high"]
    if codec == "h264_qsv":
        return ["-c:v", codec, "-preset", "veryfast", "-global_quality", q]
    if codec == "h264_amf":
        return ["-c:v", codec, "-quality", "speed", "-rc", "cqp", "-qp_i", q, "-qp_p", q]
    if codec == "h264_videotoolbox":
        return ["-c:v", codec, "-q:v", str(max(40, 100 - 2 * int(crf)))]
    return ["-c:v", "libx264", *(X264_TURBO if preset == "turbo" else ["-preset", preset]), "-crf", q]


HW_NAMES = {"libx264": "procesador (x264 turbo)", "h264_nvenc": "placa NVIDIA (NVENC)",
            "h264_qsv": "gráfica Intel (Quick Sync)", "h264_amf": "gráfica AMD (AMF)",
            "h264_videotoolbox": "Mac (VideoToolbox)"}
_BEST_ENC = {}


def best_encoder(W, H, fps):
    """Prueba en esta PC los codificadores disponibles con un QR real y elige el más rápido que se lea bien.
    Sirve también para las gráficas integradas de Intel/AMD, no solo para las placas dedicadas."""
    key = (W, H)
    if key in _BEST_ENC:
        return _BEST_ENC[key]
    n_frames, g = 45, 8
    txt = "PRUEBA:" + "0123456789ABCDEF" * 30
    qr = make_qr_matrix(txt, "M", 20)
    small = np.full((n_frames, H // g, W // g), 255, np.uint8)
    rng = np.random.default_rng(1)
    for i in range(n_frames):
        small[i, 4:4 + qr.shape[0], 4:4 + qr.shape[0]] = qr
        small[i, 4:H // g - 4, 8 + qr.shape[0]:W // g - 4] = rng.integers(
            0, 2, (H // g - 8, W // g - 12 - qr.shape[0]), dtype=np.uint8) * 255
    raw, best = small.tobytes(), ("libx264", 1e9)
    TMP_DIR.mkdir(parents=True, exist_ok=True)
    for codec in ["libx264"] + [e for e in available_encoders() if e in HW_NAMES and e != "libx264"]:
        out = TMP_DIR / f"prueba_{codec}.mp4"
        cmd = [ffmpeg_exe(), "-hide_banner", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray",
               "-s", f"{W // g}x{H // g}", "-framerate", str(fps), "-i", "-",
               "-vf", f"format=yuv420p,scale={W}:{H}:flags=neighbor", *codec_args(codec, 16), str(out)]
        try:
            t = time.perf_counter()
            r = subprocess.run(cmd, input=raw, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=40,
                               creationflags=NO_WINDOW)
            t = time.perf_counter() - t
            if r.returncode == 0 and (codec == "libx264" or t < best[1] * 0.9):
                _, fr = iter_video_frames(out, small=(W // g, H // g))
                frs = list(fr)
                f = frs[-1] if frs else None
                if f is not None and any(x == txt for x, _ in zx_read(
                        cv2.resize(f[:qr.shape[0] + 8, :qr.shape[0] + 8], None, fx=3, fy=3,
                                   interpolation=cv2.INTER_NEAREST))):
                    best = (codec, t)
        except Exception:
            pass
        finally:
            try:
                os.remove(out)
            except OSError:
                pass
    _BEST_ENC[key] = best[0]
    return best[0]


_HWACCELS = None


def pick_hwaccel(path, dur):
    """¿Conviene que la gráfica (dedicada o integrada) descomprima el video? Se cronometran 2 s de cada forma."""
    global _HWACCELS
    if dur < 60:
        return None
    if _HWACCELS is None:
        try:
            out = subprocess.run([ffmpeg_exe(), "-hide_banner", "-hwaccels"], capture_output=True, text=True,
                                 creationflags=NO_WINDOW).stdout.split()
            pref = ("d3d11va", "dxva2") if IS_WINDOWS else (("videotoolbox",) if sys.platform == "darwin"
                                                            else ("vaapi",))
            _HWACCELS = [h for h in ("cuda",) + pref if h in out]
        except Exception:
            _HWACCELS = []

    def clock(hw):
        cmd = [ffmpeg_exe(), "-hide_banner", "-loglevel", "error", *(["-hwaccel", hw] if hw else []),
               "-ss", str(dur / 2), "-t", "2", "-i", str(path), "-map", "0:v:0",
               "-vf", "scale=240:-2:flags=area", "-f", "null", "-"]
        try:
            t = time.perf_counter()
            r = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=30,
                               creationflags=NO_WINDOW)
            return time.perf_counter() - t if r.returncode == 0 and not r.stderr else 1e9
        except Exception:
            return 1e9
    best, tb = None, clock(None) * 0.85 if _HWACCELS else 0
    for hw in _HWACCELS:
        t = clock(hw)
        if t < tb:
            best, tb = hw, t
    return best


# --------------------------------------------------------------------------------------
# Escritor de video (pipe hacia FFmpeg, con división en partes)
# --------------------------------------------------------------------------------------
class FFmpegWriter:
    def __init__(self, base_path: Path, s: EncodeSettings, fpp: int, n_parts: int, scale: int = 1):
        self.base = base_path
        self.s = s
        self.fpp = fpp
        self.n_parts = n_parts
        self.scale = scale       # los cuadros llegan reducidos y FFmpeg los agranda (mucho menos para mover)
        self.part = 0
        self.in_part = 0
        self.proc = None
        self.logf = None
        self.paths = []

    def _path_for(self, part):
        if self.n_parts > 1:
            return self.base.with_name(f"{self.base.stem}_parte{part:02d}de{self.n_parts:02d}.mp4")
        return self.base

    def _open(self):
        s = self.s
        self.part += 1
        self.in_part = 0
        path = self._path_for(self.part)
        self.paths.append(str(path))
        g = self.scale
        vf = ["format=yuv420p"]
        if g > 1:
            vf.append(f"scale={s.width}:{s.height}:flags=neighbor")
        if s.rep > 1:
            vf.append(f"fps={s.fps}")          # repite cada QR 'rep' veces sin re-enviar píxeles
        cmd = [ffmpeg_exe(), "-hide_banner", "-loglevel", "error", "-y",
               "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{s.width // g}x{s.height // g}",
               "-framerate", f"{s.fps}/{s.rep}", "-i", "-", "-vf", ",".join(vf)]
        cmd += codec_args(s.codec, s.crf, s.preset)
        cmd += ["-g", str(int(s.fps * 2)), "-r", str(s.fps), "-movflags", "+faststart", str(path)]
        self.logf = open(str(path) + ".log", "w+", encoding="utf-8", errors="replace")
        self.proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=self.logf,
                                     creationflags=NO_WINDOW, bufsize=max(1 << 20, 4 * s.width * s.height // (g * g)))

    def _close_current(self, check=True):
        if not self.proc:
            return
        try:
            self.proc.stdin.close()
        except Exception:
            pass
        rc = self.proc.wait()
        self.logf.seek(0)
        log = self.logf.read()
        self.logf.close()
        logpath = self.logf.name
        self.proc = None
        if check and rc != 0:
            raise RuntimeError(f"FFmpeg terminó con error {rc}:\n{log[-1500:]}")
        try:
            os.remove(logpath)
        except Exception:
            pass

    def write(self, frame: np.ndarray):
        if self.proc is None or (self.fpp and self.in_part >= self.fpp):
            self._close_current()
            self._open()
        try:
            self.proc.stdin.write(frame.data)
        except (BrokenPipeError, OSError):
            self.logf.flush()
            self.logf.seek(0)
            log = self.logf.read()
            hint = ""
            if "nvenc" in log.lower() or "cuda" in log.lower():
                hint = "\n➜ NVENC no disponible: elegí «Automático» o «libx264 (CPU)»."
            raise RuntimeError(f"FFmpeg se cerró inesperadamente:\n{log[-1500:]}{hint}")
        self.in_part += 1

    def close(self):
        self._close_current()

    def kill(self):
        if self.proc:
            try:
                self.proc.kill()
            except Exception:
                pass
            try:
                self.logf.close()
            except Exception:
                pass
            self.proc = None


class FrameComposer:
    """Ubica la grilla de QR en cada fotograma.
       - Escalado 'vecino más cercano' → bordes perfectamente nítidos.
       - Con 'align', cada módulo mide exactamente module_px y arranca en múltiplo de 8 px:
         con 8 o 16 px cada módulo cae en bloques 8×8 lisos del códec (H.264/VP9/AV1),
         que casi no se degradan al recomprimir. Es lo que más ayuda a sobrevivir a YouTube."""

    def __init__(self, s: EncodeSettings, data_version: int):
        self.s = s
        self.data_n = 17 + 4 * data_version
        self.step = align_step(s.width, s.height, int(s.module_px), s.align)
        # Los cuadros se arman reducidos 'g' veces (1 píxel por módulo si está alineado)
        self.g = self.step if s.width % self.step == 0 and s.height % self.step == 0 \
            and int(s.module_px) % self.step == 0 else 1
        self.blank = np.full((s.height // self.g, s.width // self.g), 255, dtype=np.uint8)

    def _scale(self, n):
        if n == self.data_n:
            return int(self.s.module_px)
        s = self.s
        sc = min(s.width // s.cols, s.height // s.rows) // (n + 2 * s.quiet)   # metadatos: lo más grande posible
        if s.align and sc >= self.step:
            sc -= sc % self.step
        if self.g > 1:
            sc = max(self.g, sc - sc % self.g)
        return max(1, sc)

    def compose(self, mats):
        s, g = self.s, self.g
        canvas = self.blank.copy()
        for k, m in enumerate(mats):
            if m is None:
                continue
            sc = self._scale(m.shape[0])
            size = m.shape[0] * sc
            x0, y0 = cell_origins(s.width, s.height, s.cols, s.rows, size, self.step)[k]
            z = size // g
            big = m if sc == g else cv2.resize(m, (z, z), interpolation=cv2.INTER_NEAREST)
            canvas[y0 // g:y0 // g + z, x0 // g:x0 // g + z] = big
        return canvas


def sha256_file(path, progress=None, block=16 * 1024 * 1024):
    h = hashlib.sha256()
    size = os.path.getsize(path)
    done = 0
    with open(path, "rb") as f:
        while True:
            b = f.read(block)
            if not b:
                break
            h.update(b)
            done += len(b)
            if progress:
                progress(done, size)
    return h.hexdigest()


ENC_CANCEL = threading.Event()
DEC_CANCEL = threading.Event()
MAX_UI_FILE = 500 * 1024 * 1024   # más grande que esto no se pasa al navegador (Gradio lo duplicaría en su caché)


def open_folder(path):
    """Abre la carpeta en el explorador del sistema (la app corre en tu propia PC)."""
    path = str(path)
    try:
        if IS_WINDOWS:
            os.startfile(path)  # type: ignore[attr-defined]
        elif sys.platform == "darwin":
            subprocess.Popen(["open", path])
        else:
            subprocess.Popen(["xdg-open", path])
    except Exception as e:
        print(f"[Decodificador] No pude abrir {path}: {e}")


def compress_ratio(path):
    """Estima cuánto se achicaría el archivo comprimiendo 4 muestras (instantáneo aunque pese muchos GB)."""
    size, inn, out = os.path.getsize(path), 0, 0
    with open(path, "rb") as f:
        for i in range(4):
            f.seek(max(0, (size - 262144) * i // 3))
            b = f.read(262144)
            inn += len(b)
            out += len(zlib.compress(b, 6))
    return out / max(1, inn)


def gzip_file(src, dst):
    """Generador: comprime a gzip por bloques y va devolviendo el avance (0-1). Siempre da los mismos bytes
    (sin fecha ni nombre), para que un reenvío parcial coincida con el video original."""
    size, done = os.path.getsize(src), 0
    c = zlib.compressobj(6, zlib.DEFLATED, 31)
    with open(src, "rb") as f, open(dst, "wb") as o:
        while True:
            b = f.read(4 << 20)
            if not b:
                break
            o.write(c.compress(b))
            done += len(b)
            yield done / max(1, size)
        o.write(c.flush())


def gunzip_file(src, dst, expected):
    """Descomprime por bloques; no escribe más de lo que declararon los metadatos."""
    d, n = zlib.decompressobj(31), 0
    with open(src, "rb") as f, open(dst, "wb") as o:
        while not d.eof:
            b = d.unconsumed_tail or f.read(1 << 20)
            if not b:
                break
            out = d.decompress(b, 8 << 20)
            n += len(out)
            if n > expected:
                raise ValueError("el contenido descomprimido es más grande que lo declarado")
            o.write(out)
    if not d.eof or n != expected:
        raise ValueError("el archivo comprimido está incompleto")


def encode_file(src_path, s: EncodeSettings, subset_spec=""):
    """Generador: codifica 'src_path' en video(s) QR. Va devolviendo (estado_md, [videos], preview).
    Si conviene, comprime antes: menos bytes = video más corto = todo más rápido, en las dos puntas."""
    ENC_CANCEL.clear()
    src_path = str(src_path)
    if os.path.getsize(src_path) == 0:
        raise ValueError("El archivo está vacío.")
    m = re.match(r"^\s*QRV:([0-9A-F]{8}):(\d+):", subset_spec or "")
    gz = TMP_DIR / f"{os.getpid()}_{int(time.time() * 1000)}.gz"
    try:
        raw = (src_path, None)
        options = [raw]
        if (s.compress or m) and compress_ratio(src_path) < 0.92:
            TMP_DIR.mkdir(parents=True, exist_ok=True)
            last = 0.0
            for fr in gzip_file(src_path, gz):
                if ENC_CANCEL.is_set():
                    yield "⛔ **Cancelado.**", [], None
                    return
                if time.time() - last > 0.7:
                    last = time.time()
                    yield f"⏳ **Comprimiendo para que el video sea más corto:** {100 * fr:.0f} %", [], None
            packed = (str(gz), {"n": os.path.basename(src_path)[-120:], "s": os.path.getsize(src_path)})
            options = [packed, raw] if s.compress else [raw, packed]
        if m and len(options) > 1:       # reenvío: usar la misma versión (comprimida o no) que el video original
            for path, z in options:
                if make_fid(sha256_file(path), int(m.group(2))) == m.group(1):
                    options = [(path, z)]
                    break
        yield from _encode(options[0][0], s, subset_spec, options[0][1])
    finally:
        try:
            os.remove(gz)
        except OSError:
            pass


def _encode(src_path, s: EncodeSettings, subset_spec, z):
    size = os.path.getsize(src_path)
    name = z["n"] + ".gz" if z else os.path.basename(src_path)
    if s.codec == "auto":
        yield "⏳ **Probando qué codificador es más rápido en esta PC…**", [], None
        s = replace(s, codec=best_encoder(s.width, s.height, s.fps))

    # --- Reenvío parcial: "QRV:<FID>:<CB>:<rangos>" o solo rangos ---
    forced_cb, want_fid, subset = None, None, None
    spec = (subset_spec or "").strip()
    if spec:
        m = re.match(r"^\s*QRV:([0-9A-F]{8}):(\d+):(.*)$", spec, re.S)
        if m:
            want_fid, forced_cb, spec = m.group(1), int(m.group(2)), m.group(3)
        subset = parse_ranges(spec)
        if not subset:
            raise ValueError("No entendí la lista de bloques a reenviar.")

    t0 = time.time()
    last = [0.0]
    # --- Paso 1: SHA-256 del archivo completo (lectura por bloques, sin cargarlo en RAM) ---
    hsh, done_b = hashlib.sha256(), 0
    with open(src_path, "rb") as f:
        while True:
            b = f.read(16 * 1024 * 1024)
            if not b:
                break
            hsh.update(b)
            done_b += len(b)
            if ENC_CANCEL.is_set():
                yield "⛔ **Cancelado.**", [], None
                return
            if time.time() - last[0] > 0.7:
                last[0] = time.time()
                yield f"⏳ **Paso 1/2 · SHA-256 del archivo:** {100 * done_b / size:.1f} %", [], None
    sha = hsh.hexdigest()
    plan = make_plan(size, s, forced_cb=forced_cb, subset_count=len(subset) if subset else None)
    fid = make_fid(sha, plan.cb)
    if want_fid and want_fid != fid:
        raise ValueError(f"El código de faltantes es del archivo {want_fid}, pero este archivo da {fid}. "
                         "¿Es el mismo archivo y el mismo tamaño de bloque?")
    if subset and subset[-1] >= plan.total:
        raise ValueError(f"Pediste el bloque {subset[-1]}, pero el archivo tiene {plan.total} bloques (0–{plan.total - 1}).")

    meta = {
        "v": FORMAT_VERSION, "name": name[-120:], "size": size, "sha256": sha, "cb": plan.cb,
        "total": plan.total, "ver": plan.version, "ecc": s.ecc, "rs": plan.rs,
        "fps": s.fps, "rep": s.rep,
        "cols": plan.per_frame, "grid": [s.cols, s.rows], "mp": s.module_px,
        "K": plan.K, "lead": plan.lead, "fpp": plan.fpp, "subset": bool(subset),
        "W": s.width, "H": s.height, "st": align_step(s.width, s.height, int(s.module_px), s.align),
    }
    if z:
        meta["z"] = z        # viaja comprimido: el receptor lo descomprime solo
    mtxt = meta_text(fid, meta)
    meta_item = ("M", mtxt)

    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    stem = re.sub(r"[^\w\-.]+", "_", Path(z["n"] if z else name).stem)[:60] or "archivo"
    base = OUT_DIR / f"{stem}_{'reenvio_' if subset else ''}qr_{stamp}.mp4"

    shown = f"`{z['n']}` · {human_bytes(z['s'])} → **{human_bytes(size)} comprimido**" if z else \
        f"`{name}` · {human_bytes(size)}"
    info = (f"**Archivo:** {shown}  \n**Codificador:** {HW_NAMES.get(s.codec, s.codec)}  \n"
            f"**SHA-256:** `{sha}`  \n**ID de transferencia:** `{fid}`  \n"
            f"**Bloques:** {plan.total:,} de {plan.cb} B · QR versión {plan.version}-{s.ecc} · "
            f"{plan.module_px} px por módulo  \n"
            f"**Paridad Reed-Solomon:** "
            f"{rs_desc(plan.rs) if plan.rs else 'no'} · "
            f"**Video:** {human_time(plan.duration_s)} en {plan.parts} parte(s)")
    if subset:
        info += f"  \n**Reenvío parcial:** {len(subset):,} bloques"

    # --- Generador de "items" (lo que va en cada QR) en orden exacto ---
    def content_items(fh):
        cb, total, rs = plan.cb, plan.total, plan.rs
        if subset:
            for idx in subset:
                fh.seek(idx * cb)
                yield ("D", fid, idx, total, fh.read(cb))
            return
        if rs:
            k, m, I = rs["k"], rs["m"], rs["I"]
            W = I * k
            acc = np.zeros((I, m, cb), dtype=np.uint8)   # I grupos × m filas de paridad (RAM: I·m·bloque)
        fh.seek(0)
        for idx in range(total):
            data = fh.read(cb)
            yield ("D", fid, idx, total, data)
            if rs:
                w, r = divmod(idx, W)
                d, t = r % I, r // I                     # grupo dentro de la ventana, columna en el grupo
                arr = np.frombuffer(data, dtype=np.uint8)
                acc[d, :, :len(arr)] ^= GF_MUL[RS_C[:m, t][:, None], arr[None, :]]
                if r == W - 1 or idx == total - 1:      # fin de la ventana → emitir sus paridades
                    for dd in range(min(I, r + 1)):
                        g = w * I + dd
                        m_g = rs_group_shape(rs, total, g)[3]
                        for j in range(m_g):
                            yield ("P", fid, g, j, acc[dd, j].tobytes())
                    acc[:] = 0

    def frames(fh):
        cols, K = plan.per_frame, plan.K   # 'cols' = QR por fotograma (toda la grilla)
        for _ in range(plan.lead):
            yield [meta_item] * cols, 0
        buf, p, nd = [], 0, 0
        for it in content_items(fh):
            while p % K == 0:
                buf.append(meta_item)
                p += 1
                if len(buf) == cols:
                    yield buf, nd
                    buf, nd = [], 0
            buf.append(it)
            nd += 1 if it[0] == "D" else 0
            p += 1
            if len(buf) == cols:
                yield buf, nd
                buf, nd = [], 0
        buf.append(meta_item)
        while len(buf) < cols:
            buf.append(None)
        yield buf, nd
        for _ in range(plan.lead):
            yield [meta_item] * cols, 0

    composer = FrameComposer(s, plan.version)
    writer = FFmpegWriter(base, s, plan.fpp, plan.parts, composer.g)
    n_data_total = len(subset) if subset else plan.total
    done_data = 0
    frames_out = 0
    preview_path = None
    window = max(4, s.workers * 4)
    t_enc = time.time()
    ex = ProcessPoolExecutor(max_workers=max(1, min(int(s.workers), 61)))   # Windows: máx. 61
    pending = deque()
    reg = Regulador()

    def consume_one():
        nonlocal done_data, frames_out, preview_path
        fut, nd = pending.popleft()
        mats = fut.result()
        frame = composer.compose(mats)
        writer.write(frame)
        frames_out += 1
        done_data += nd
        if preview_path is None and nd > 0:
            preview_path = str(base.with_suffix(".preview.png"))
            cv2.imwrite(preview_path, cv2.resize(frame, (s.width, s.height), interpolation=cv2.INTER_NEAREST))

    def status():
        el = time.time() - t_enc
        frac = done_data / max(1, n_data_total)
        eta = el / frac - el if frac > 0.001 else 0
        return (info + f"\n\n⏳ **Paso 2/2 · Generando video…** {frac * 100:.1f} %  \n"
                f"Bloques: {done_data:,}/{n_data_total:,} · Fotogramas únicos: {frames_out:,}/{plan.distinct_frames:,} · "
                f"{frames_out / max(el, 1e-6):.1f} fps de render · transcurrido {human_time(el)} · "
                f"restante ≈ {human_time(eta)}" + (f"  \n🌡 {reg.texto()}" if reg.texto() else ""))

    try:
        with open(src_path, "rb") as fh:
            for items, nd in frames(fh):
                if ENC_CANCEL.is_set():
                    raise InterruptedError
                pending.append((ex.submit(_worker_build, items, s.ecc, plan.version, "Q"), nd))
                while len(pending) >= window:
                    consume_one()
                reg.paso()
                if time.time() - last[0] > 0.7:
                    last[0] = time.time()
                    yield status(), [], preview_path
            while pending:
                if ENC_CANCEL.is_set():
                    raise InterruptedError
                consume_one()
                reg.paso()
        writer.close()
    except InterruptedError:
        writer.kill()
        ex.shutdown(wait=False, cancel_futures=True)
        yield info + "\n\n⛔ **Cancelado.** (Los videos parciales quedaron en la carpeta `salidas`.)", [], preview_path
        return
    except GeneratorExit:
        writer.kill()
        ex.shutdown(wait=False, cancel_futures=True)
        raise
    except Exception:
        writer.kill()
        ex.shutdown(wait=False, cancel_futures=True)
        raise
    ex.shutdown(wait=True)

    el = time.time() - t0
    total_mb = sum(os.path.getsize(p) for p in writer.paths if os.path.exists(p))
    final = (info + f"\n\n✅ **Listo en {human_time(el)}.** {len(writer.paths)} video(s) · "
             f"{human_bytes(total_mb)} en total  \n📁 `{OUT_DIR}`")
    if not subset:
        final += ("\n\n> En YouTube: subilo como *No listado*, esperá a que termine el procesamiento en HD/4K "
                  "y descargalo en la máxima calidad (ver README).")
    yield final, writer.paths, preview_path


# --------------------------------------------------------------------------------------
# Lectura de QR
# --------------------------------------------------------------------------------------
_ZX_FMT = None
_ZX_HAS_DENOISE = None


def zx_read(img, rotate=False, denoise=False):
    """Devuelve [(texto, puntos 4x2)] de todos los QR del fotograma (escala de grises)."""
    global _ZX_FMT, _ZX_HAS_DENOISE
    out = []
    if zxingcpp is not None:
        if _ZX_FMT is None:
            _ZX_FMT = zxingcpp.BarcodeFormat.QRCode
        kw = dict(formats=_ZX_FMT, try_rotate=rotate, try_invert=False)
        if denoise and _ZX_HAS_DENOISE is not False:
            kw["try_denoise"] = True
        try:
            res = zxingcpp.read_barcodes(img, **kw)
            if denoise:
                _ZX_HAS_DENOISE = True
        except TypeError:
            kw.pop("try_denoise", None)
            _ZX_HAS_DENOISE = False
            res = zxingcpp.read_barcodes(img, **kw)
        for r in res:
            t = r.text
            if not t:
                continue
            try:
                p = r.position
                pts = [(p.top_left.x, p.top_left.y), (p.top_right.x, p.top_right.y),
                       (p.bottom_right.x, p.bottom_right.y), (p.bottom_left.x, p.bottom_left.y)]
            except Exception:
                pts = None
            out.append((t, pts))
        return out
    # Respaldo: detector de OpenCV (más lento)
    det = cv2.QRCodeDetector()
    ok, texts, pts, _ = det.detectAndDecodeMulti(img)
    if ok:
        for t, p in zip(texts, pts if pts is not None else []):
            if t:
                out.append((t, [tuple(map(float, q)) for q in p]))
    return out


def decode_job(frames, expected, rotate=False):
    """Prueba los fotogramas de una 'escena' (el mismo QR repetido) hasta leer 'expected' códigos.
       Devuelve (items_parseados, polígonos, n_qr_leídos)."""
    found = {}
    for fr in frames:
        for t, pts in zx_read(fr, rotate=rotate):
            found.setdefault(t, pts)
        if len(found) >= expected:
            break
        # Segundo intento: binarización Otsu tras un desenfoque leve (artefactos de compresión)
        g = cv2.GaussianBlur(fr, (3, 3), 0)
        _, bw = cv2.threshold(g, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
        for t, pts in zx_read(bw, rotate=rotate, denoise=True):
            found.setdefault(t, pts)
        if len(found) >= expected:
            break
    items = []
    for t in found:
        it = parse_qr_text(t)
        if it is not None:
            items.append(it)
    return items, [p for p in found.values() if p], len(found)


def fast_job(frames, lay):
    """Lector rápido: los cuadros ya vienen con 1 píxel por módulo y se sabe dónde está cada QR, así que no hay
    nada que buscar. ~8 veces menos trabajo por QR que analizar la imagen entera."""
    n, k = lay["n"], lay["k"]
    items = []
    for x, y in lay["cells"]:
        for fr in frames:
            c = fr[y:y + n * k, x:x + n * k]
            if k > 1:
                c = cv2.resize(c, (n, n), interpolation=cv2.INTER_AREA)
            m = np.full((n + 8, n + 8), 255, np.uint8)
            m[4:-4, 4:-4] = np.where(c > 127, 255, 0)
            m = m.repeat(2, 0).repeat(2, 1)
            r = zxingcpp.read_barcodes(m, formats=zxingcpp.BarcodeFormat.QRCode, is_pure=True, try_rotate=False,
                                       try_invert=False, try_downscale=False)
            it = parse_qr_text(r[0].text) if r else None
            if it is not None and it[0] != "X":
                items.append(it)
                break
    return items, [], len(items)


# --------------------------------------------------------------------------------------
# Sesiones de recepción (persisten en disco → se pueden reanudar)
# --------------------------------------------------------------------------------------
def _safe_name(name):
    name = os.path.basename(str(name or "")).strip()
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name)
    return name[:150] or "archivo"


def _unique_path(folder: Path, name: str) -> Path:
    p = folder / name
    if not p.exists():
        return p
    stem, suf = Path(name).stem, Path(name).suffix
    i = 1
    while True:
        q = folder / f"{stem} ({i}){suf}"
        if not q.exists():
            return q
        i += 1


class Session:
    def __init__(self, fid: str):
        self.fid = fid
        self.dir = SESS_DIR / fid
        self.dir.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.meta = None
        self.total = None
        self.cb = None
        self.last_len = None
        self.rs = None            # parámetros Reed-Solomon {k, m, I, N} (vienen en los metadatos)
        self.recv = None          # np.uint8[total]: 0 falta, 1 recibido, 2 recuperado por paridad
        self.par = None           # np.uint8[n_grupos * m]: paridades recibidas
        self.pending = {}         # bloques que llegan antes de conocer el tamaño de bloque
        self.pending_par = {}
        self.stats = {"nuevos": 0, "duplicados": 0, "corruptos": 0, "paridad": 0, "recuperados": 0}
        self.done_path = None
        self.verified = None
        self.message = ""
        self.version = 0          # sube con cada cambio (para refrescar la UI)
        self._fh = None
        self._ph = None
        self._last_save = 0.0
        self._load()

    # ---------- persistencia ----------
    def _load(self):
        st = self.dir / "estado.json"
        if not st.exists():
            return
        try:
            d = json.loads(st.read_text(encoding="utf-8"))
            self.meta, self.total, self.cb = d.get("meta"), d.get("total"), d.get("cb")
            self.last_len, self.rs = d.get("last_len"), d.get("rs")
            self.stats.update(d.get("stats", {}))
            self.done_path, self.verified = d.get("done_path"), d.get("verified")
            self.message = d.get("message", "")
            if (self.dir / "recibidos.npy").exists():
                self.recv = np.load(self.dir / "recibidos.npy")
            elif self.total:
                self.recv = np.zeros(self.total, np.uint8)
            if (self.dir / "paridad.npy").exists():
                self.par = np.load(self.dir / "paridad.npy")
        except Exception:
            traceback.print_exc()

    def save(self, force=False):
        with self.lock:
            now = time.time()
            if not force and now - self._last_save < 3:
                return
            self._last_save = now
            d = {"fid": self.fid, "meta": self.meta, "total": self.total, "cb": self.cb, "last_len": self.last_len,
                 "rs": self.rs, "stats": self.stats, "done_path": self.done_path, "verified": self.verified,
                 "message": self.message}
            tmp = self.dir / "estado.json.tmp"
            tmp.write_text(json.dumps(d, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, self.dir / "estado.json")
            if self.recv is not None:
                np.save(self.dir / "recibidos.npy", self.recv)
            if self.par is not None:
                np.save(self.dir / "paridad.npy", self.par)
            for h in (self._fh, self._ph):
                if h:
                    h.flush()

    def close_files(self):
        with self.lock:
            for attr in ("_fh", "_ph"):
                h = getattr(self, attr)
                if h:
                    try:
                        h.close()
                    except Exception:
                        pass
                    setattr(self, attr, None)

    def _file(self, which):
        attr, fname = ("_fh", "datos.part") if which == "d" else ("_ph", "paridad.part")
        h = getattr(self, attr)
        if h is None:
            p = self.dir / fname
            h = open(p, "r+b" if p.exists() else "w+b")
            setattr(self, attr, h)
        return h

    # ---------- ingreso de datos ----------
    def _ensure_total(self, total):
        if self.total is None:
            self.total = int(total)
            self.recv = np.zeros(self.total, np.uint8)
            self._ensure_rs()
            return True
        return self.total == int(total)

    def _ensure_rs(self, rs=None):
        if self.rs is None and rs:
            self.rs = dict(rs)
        if self.rs and self.total and self.par is None:
            self.par = np.zeros(rs_group_count(self.rs, self.total) * self.rs["m"], np.uint8)

    def group_of(self, idx):
        return rs_group_of(self.rs, idx)

    def _set_cb(self, cb):
        if self.cb is None:
            self.cb = int(cb)

    def _flush_pending(self):
        """Escribe lo que llegó antes de conocer tamaño de bloque / total / grupos."""
        if self.cb is None or self.total is None:
            return
        if self.pending:
            pend, self.pending = self.pending, {}
            for i, pl in pend.items():
                if i < self.total:
                    self._write_data(i, pl)
        if self.pending_par and self.par is not None:
            pp, self.pending_par = self.pending_par, {}
            for (g, j), pl in pp.items():
                self._write_parity(g, j, pl)

    def _write_data(self, idx, payload):
        if self.recv[idx]:
            return
        if idx < self.total - 1 and len(payload) != self.cb:
            self.stats["corruptos"] += 1
            return
        fh = self._file("d")
        fh.seek(idx * self.cb)
        fh.write(payload)
        if idx == self.total - 1:
            self.last_len = len(payload)
        self.recv[idx] = 1
        self.stats["nuevos"] += 1
        self.version += 1

    def _write_parity(self, g, j, payload):
        m = self.rs["m"]
        p = g * m + j
        if self.par is None or j >= m or p >= len(self.par) or self.par[p] or len(payload) != self.cb:
            return
        ph = self._file("p")
        ph.seek(p * self.cb)
        ph.write(payload)
        self.par[p] = 1
        self.stats["paridad"] += 1
        self.version += 1

    def set_meta(self, meta):
        with self.lock:
            if self.meta is None or (self.meta.get("subset") and not meta.get("subset")):
                first = self.meta is None
                self.meta = meta
                if first:
                    self.version += 1
            if not self._ensure_total(meta["total"]):
                self.message = "⚠️ Metadatos inconsistentes con los bloques recibidos."
                return
            if meta.get("rs"):
                self._ensure_rs(meta["rs"])
            self._set_cb(meta["cb"])
            self._flush_pending()

    def add_data(self, idx, total, payload):
        with self.lock:
            if not self._ensure_total(total) or idx >= self.total:
                self.stats["corruptos"] += 1
                return False
            if self.recv[idx]:
                self.stats["duplicados"] += 1
                return False
            if self.cb is None:
                if idx < self.total - 1 or self.total == 1:
                    self._set_cb(len(payload))
                    self._flush_pending()
                else:
                    if idx not in self.pending:
                        self.pending[idx] = payload
                    return False
            before = self.stats["nuevos"]
            self._write_data(idx, payload)
            self._flush_pending()
            self.save()
            return self.stats["nuevos"] > before

    def add_parity(self, g, j, payload):
        with self.lock:
            if self.cb is None:
                self._set_cb(len(payload))     # la paridad siempre mide un bloque completo
            self._flush_pending()
            if self.par is None:               # faltan los metadatos (llegan cada pocos segundos)
                if len(self.pending_par) < 5000:
                    self.pending_par.setdefault((g, j), payload)
                return False
            p = g * self.rs["m"] + j
            if j >= self.rs["m"] or p >= len(self.par):
                return False
            if self.par[p]:
                self.stats["duplicados"] += 1
                return False
            self._write_parity(g, j, payload)
            self.save()
            return True

    # ---------- estado ----------
    def received_count(self):
        return int(np.count_nonzero(self.recv)) if self.recv is not None else 0

    def missing(self):
        if self.recv is None:
            return np.array([], dtype=np.int64)
        return np.flatnonzero(self.recv == 0)

    def is_complete(self):
        return self.recv is not None and bool(self.recv.all())

    def recoverable_info(self):
        """(grupos recuperables, bloques recuperables): grupos donde faltan ≤ paridades recibidas."""
        if self.recv is None or not self.rs or self.par is None:
            return [], 0
        miss = np.flatnonzero(self.recv == 0)
        if miss.size == 0:
            return [], 0
        ng, m = rs_group_count(self.rs, self.total), self.rs["m"]
        cnt = np.bincount(self.group_of(miss), minlength=ng)
        parcnt = self.par[:ng * m].reshape(ng, m).sum(axis=1)
        ok = (cnt > 0) & (cnt <= parcnt)
        return np.flatnonzero(ok).tolist(), int(cnt[ok].sum())

    def recoverable(self):
        return self.recoverable_info()[0]

    def try_recover(self):
        """Reed-Solomon: con e bloques faltantes y e paridades del grupo se resuelve un sistema e×e en GF(256)."""
        with self.lock:
            groups, _ = self.recoverable_info()
            if not groups or self.cb is None:
                return 0
            cb, T, rs = self.cb, self.total, self.rs
            m = rs["m"]
            size = (self.meta or {}).get("size")
            fh, ph = self._file("d"), self._file("p")
            n = 0
            for g in groups:
                start, step, k_g, m_g = rs_group_shape(rs, T, g)
                members = np.arange(start, start + step * k_g, step)
                miss_t = np.flatnonzero(self.recv[members] == 0)       # columnas faltantes del grupo
                if (T - 1) in members[miss_t] and size is None:
                    continue
                rows = np.array([j for j in range(m_g) if self.par[g * m + j]][:len(miss_t)])
                e = len(miss_t)
                # Síndromes: paridad ⊕ Σ C[j,t]·dato_t de los bloques que SÍ llegaron
                S = np.zeros((e, cb), dtype=np.uint8)
                for r_i, j in enumerate(rows):
                    ph.seek((g * m + int(j)) * cb)
                    S[r_i] = np.frombuffer(ph.read(cb).ljust(cb, b"\0"), dtype=np.uint8)
                for t, i in enumerate(members):
                    if self.recv[i] == 0:
                        continue
                    Li = cb if i < T - 1 else (self.last_len or 0)
                    fh.seek(int(i) * cb)
                    d = np.frombuffer(fh.read(Li).ljust(Li, b"\0"), dtype=np.uint8)
                    S[:, :Li] ^= GF_MUL[RS_C[rows, t][:, None], d[None, :]]
                Ainv = gf_mat_inv(RS_C[rows][:, miss_t])
                X = np.bitwise_xor.reduce(GF_MUL[Ainv[:, :, None], S[None, :, :]], axis=1)
                for a, t in enumerate(miss_t):
                    i = int(members[t])
                    L = cb if i < T - 1 else size - (T - 1) * cb
                    fh.seek(i * cb)
                    fh.write(X[a, :L].tobytes())
                    if i == T - 1:
                        self.last_len = L
                    self.recv[i] = 2
                    n += 1
            self.stats["recuperados"] += n
            self.version += 1
            self.save(force=True)
            return n

    def finalize(self):
        """Recupera por paridad si hace falta, verifica SHA-256 y mueve el archivo a 'recibidos'."""
        with self.lock:
            if self.done_path and os.path.exists(self.done_path):
                return True, self.done_path
            if not self.is_complete():
                self.try_recover()
            if not self.is_complete():
                miss = len(self.missing())
                self.message = f"Faltan {miss:,} bloques."
                return False, None
            size = self.meta["size"] if self.meta else (self.total - 1) * self.cb + (self.last_len or 0)
            self.close_files()
            part = self.dir / "datos.part"
            with open(part, "r+b") as f:
                f.truncate(size)
            sha = sha256_file(part)
            if self.meta:
                self.verified = sha == self.meta["sha256"]
                name = _safe_name(self.meta.get("name"))
            else:
                self.verified = None
                name = f"archivo_{self.fid}.bin"
            if self.verified is False:
                self.message = ("❌ El SHA-256 final NO coincide. Borrá la sesión y volvé a escanear "
                                "(muy raro: indicaría un error del lector).")
                self.save(force=True)
                return False, None
            dest = _unique_path(RECV_DIR, name)
            shutil.move(str(part), str(dest))
            for f in ("paridad.part",):
                try:
                    os.remove(self.dir / f)
                except Exception:
                    pass
            self.done_path = str(dest)
            z = (self.meta or {}).get("z")
            if z and self.verified:              # viajó comprimido: devolverlo a su forma original
                final = _unique_path(RECV_DIR, _safe_name(z.get("n")))
                try:
                    gunzip_file(dest, final, int(z["s"]))
                    os.remove(dest)
                    self.done_path = str(final)
                except Exception as e:
                    final.unlink(missing_ok=True)
                    self.message = f"⚠️ Llegó bien, pero no pude descomprimirlo ({e}). Quedó como .gz."
                    self.version += 1
                    self.save(force=True)
                    return True, self.done_path
            self.message = ("✅ Archivo reconstruido y **SHA-256 verificado**." if self.verified else
                            "⚠️ Archivo reconstruido, pero no llegaron los metadatos: no se pudo verificar el SHA-256.")
            self.version += 1
            self.save(force=True)
            return True, self.done_path


class SessionManager:
    def __init__(self):
        self.sessions = {}
        self.current = None
        self.lock = threading.Lock()
        self.version = 0
        for st in sorted(SESS_DIR.glob("*/estado.json"), key=lambda p: p.stat().st_mtime):
            fid = st.parent.name
            try:
                self.sessions[fid] = Session(fid)
                self.current = fid
            except Exception:
                traceback.print_exc()

    def get(self, fid, create=True):
        with self.lock:
            s = self.sessions.get(fid)
            if s is None and create:
                s = Session(fid)
                self.sessions[fid] = s
                self.version += 1
            return s

    def ingest(self, item):
        """Mete un QR parseado en su sesión. Devuelve True si aportó un bloque nuevo."""
        kind, fid = item[0], item[1]
        if not re.fullmatch(r"[0-9A-F]{8}", fid or ""):
            return False
        s = self.get(fid)
        self.current = fid
        if kind == "M":
            s.set_meta(item[2])
            return False
        if kind == "D":
            return s.add_data(item[2], item[3], item[4])
        if kind == "P":
            return s.add_parity(item[2], item[3], item[4])
        if kind == "X":
            with s.lock:
                s.stats["corruptos"] += 1
        return False

    def expected_codes(self, default=1):
        s = self.sessions.get(self.current) if self.current else None
        if s and s.meta:
            return int(s.meta.get("cols", default))
        return default

    def delete(self, fid):
        with self.lock:
            s = self.sessions.pop(fid, None)
            if s:
                s.close_files()
            shutil.rmtree(SESS_DIR / fid, ignore_errors=True)
            if self.current == fid:
                self.current = next(iter(self.sessions), None)
            self.version += 1

    def choices(self):
        out = []
        for fid, s in self.sessions.items():
            name = (s.meta or {}).get("name", "(sin metadatos aún)")
            pct = (100 * s.received_count() / s.total) if s.total else 0
            tag = "✅" if s.done_path else f"{pct:.0f}%"
            out.append((f"{fid} · {name} · {tag}", fid))
        return out


MANAGER = None  # se crea en main() (no en los procesos hijos)


# --------------------------------------------------------------------------------------
# Decodificación desde archivos de video
# --------------------------------------------------------------------------------------
def probe_video(path):
    p = subprocess.run([ffmpeg_exe(), "-hide_banner", "-i", str(path)], capture_output=True, text=True,
                       errors="replace", creationflags=NO_WINDOW)
    err = p.stderr
    m = re.search(r"Stream #\d+:\d+.*?Video:.*?(\d{2,5})x(\d{2,5})", err)
    if not m:
        raise RuntimeError(f"No pude leer el video '{path}'.\n{err[-800:]}")
    W, H = int(m.group(1)), int(m.group(2))
    fps = re.search(r"(\d+(?:\.\d+)?) fps", err)
    dur = re.search(r"Duration: (\d+):(\d+):(\d+(?:\.\d+)?)", err)
    fps = float(fps.group(1)) if fps else 30.0
    dur = (int(dur.group(1)) * 3600 + int(dur.group(2)) * 60 + float(dur.group(3))) if dur else 0.0
    return W, H, fps, dur


def iter_video_frames(path, max_h=None, small=None, ss=0.0, t=None, hw=None):
    """Fotogramas en gris. small=(w, h): FFmpeg los entrega ya reducidos (lector rápido). ss/t: solo ese tramo."""
    W, H, fps, dur = probe_video(path)
    vf = []
    if small:
        W, H = small
        vf = ["-vf", f"scale={W}:{H}:flags=area,format=gray"]
    elif max_h and H > max_h:
        w2 = int(round(W * max_h / H / 2)) * 2
        W, H = w2, max_h
        vf = ["-vf", f"scale={W}:{H}:flags=area"]
    sync = ["-fps_mode", "passthrough"] if ffmpeg_major() >= 5 else ["-vsync", "0"]
    cut = (["-ss", f"{ss:.3f}"] if ss else []) + (["-t", f"{t:.3f}"] if t else [])
    cmd = [ffmpeg_exe(), "-hide_banner", "-loglevel", "error", *(["-hwaccel", hw] if hw else []), *cut,
           "-i", str(path), "-map", "0:v:0", *sync, *vf, "-f", "rawvideo", "-pix_fmt", "gray", "-"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=NO_WINDOW,
                            bufsize=max(1 << 20, W * H * 4))
    n = W * H

    def gen():
        try:
            while True:
                buf = proc.stdout.read(n)
                if not buf or len(buf) < n:
                    break
                yield np.frombuffer(buf, dtype=np.uint8).reshape(H, W)
        finally:
            try:
                proc.kill()
            except Exception:
                pass
    return (W, H, fps, dur), gen()


SCENE_THRESHOLD = 12.0   # diferencia media (miniatura 1/8) para considerar que cambió el QR
MAX_SCENE = 6


def _find_layout(path, mgr):
    """Busca los metadatos en los primeros segundos y devuelve la geometría para el lector rápido (o None).
    Las partes 2, 3… no empiezan con metadatos: alcanza con reconocer a qué recepción pertenecen."""
    if zxingcpp is None:
        return None
    (_, _, fps, _), frames = iter_video_frames(path, t=6.5)
    step = max(1, int(fps / 5))
    try:
        for i, fr in enumerate(frames):
            if i % step or DEC_CANCEL.is_set():
                continue
            for it in decode_job([fr], 1)[0]:
                mgr.ingest(it)
                s = mgr.sessions.get(it[1])
                if s and s.meta:
                    return fast_layout(s.meta)
    finally:
        frames.close()
    return None


def _read_pass(path, frames, info, job, expected, workers, reg, stat, title, small, give_up=0):
    """Una pasada de lectura. 'job(cuadros, esperados)' lee una escena (el mismo QR repetido).
    give_up: si tras esa cantidad de cuadros no se leyó ningún bloque, abandona (stat['hits'] queda en 0)."""
    mgr = MANAGER
    W, H, fps, est = info
    est = max(1, est)
    t0, last_y = time.time(), 0.0
    nf = qr_ok = 0
    new0 = stat["new"]
    pending = deque()
    scene, prev = [], None

    def submit(sc):
        cand = [sc[-1]] + ([sc[len(sc) // 2]] if len(sc) >= 3 else []) + ([sc[0]] if len(sc) >= 2 else [])
        pending.append(ex.submit(job, cand, expected()))

    def consume(fut):
        nonlocal qr_ok
        items, _, n = fut.result()
        qr_ok += n
        stat["max"] = max(stat["max"], n)
        for it in items:
            if it[0] in "DP":
                stat["hits"] += 1
            if it[0] == "D" and stat.get("part") is None:
                s = mgr.sessions.get(it[1])
                loc = block_location(s.meta, it[2]) if s and s.meta else None
                if loc:
                    stat["part"], stat["fid"] = loc[0], it[1]
            if it[0] == "D":
                stat["fid"] = it[1]
            if mgr.ingest(it):
                stat["new"] += 1

    with ThreadPoolExecutor(max_workers=workers) as ex:
        for fr in frames:
            if DEC_CANCEL.is_set() or (give_up and nf >= give_up and not stat["hits"]):
                break
            nf += 1
            th = fr if small else cv2.resize(fr, (max(8, W // 8), max(8, H // 8)), interpolation=cv2.INTER_AREA)
            if scene and (len(scene) >= MAX_SCENE or cv2.absdiff(th, prev).mean() > SCENE_THRESHOLD):
                submit(scene)
                scene = []
            scene.append(fr)
            prev = th
            while len(pending) >= workers + 2:
                consume(pending.popleft())
            reg.paso()
            if time.time() - last_y > 0.8:
                last_y = time.time()
                el = max(1e-6, time.time() - t0)
                left = max(0, est - nf) / max(1e-6, nf / el)
                yield (f"🎞️ {title}  \nAvance: {min(100, 100 * nf / est):.1f} % · **{nf / el / max(1, fps):.1f}× la "
                       f"velocidad del video** · restante ≈ {human_time(left)} · QR leídos: {qr_ok:,} · "
                       f"bloques nuevos: {stat['new'] - new0:,}" + (f"  \n🌡 {reg.texto()}" if reg.texto() else ""))
        if scene and not DEC_CANCEL.is_set():
            submit(scene)
        while pending:
            consume(pending.popleft())
    frames.close()              # corta FFmpeg si se canceló a mitad de camino
    stat["nf"] += nf
    stat["qr"] += qr_ok


def _slow_windows(s, part, dur):
    """Tramos [(inicio, duración)] de esta parte donde faltan bloques que la paridad no puede recuperar."""
    miss = s.missing()
    groups, _ = s.recoverable_info()
    if groups:
        bad = np.ones(rs_group_count(s.rs, s.total), bool)
        bad[groups] = False
        miss = miss[bad[s.group_of(miss)]]
    wins = []
    for idx in miss.tolist():
        loc = block_location(s.meta, idx)
        if not loc or loc[0] != part:
            continue
        a, b = max(0.0, loc[1] - 0.7), loc[1] + 0.9
        if wins and a <= wins[-1][1] + 1.0:
            wins[-1][1] = max(b, wins[-1][1])
        else:
            wins.append([a, b])
    if sum(b - a for a, b in wins) > 0.5 * dur or len(wins) > 200:
        return [(0.0, None)]
    return [(a, b - a) for a, b in wins]


def decode_videos(paths, max_h=None, workers=None):
    """Generador: lee uno o varios videos y va devolviendo el estado (texto).
    1) Lector rápido: FFmpeg entrega el video ya reducido a 1 píxel por módulo.
    2) Solo si después de la paridad siguen faltando bloques, relee esos tramos con el lector completo."""
    DEC_CANCEL.clear()
    mgr = MANAGER
    workers = max(1, int(workers or CPU))
    reg = Regulador()
    for vi, path in enumerate(paths, 1):
        t0 = time.time()
        W, H, fps, dur = probe_video(path)
        name = f"**Video {vi}/{len(paths)}:** `{os.path.basename(str(path))}` ({W}x{H}, {fps:.0f} fps)"
        stat = {"nf": 0, "qr": 0, "new": 0, "hits": 0, "max": 1, "part": None, "fid": None}
        full_expected = lambda: max(mgr.expected_codes(1), stat["max"])     # noqa: E731
        yield f"🎞️ {name}  \nPreparando la lectura…"
        lay = _find_layout(path, mgr)
        hw = pick_hwaccel(path, dur)
        how = " · con aceleración gráfica" if hw else ""
        if lay:
            info, frames = iter_video_frames(path, small=(lay["w"], lay["h"]), hw=hw)
            yield from _read_pass(path, frames, (lay["w"], lay["h"], fps, int(dur * fps)),
                                  lambda fr, _e: fast_job(fr, lay), lambda: 0, workers, reg, stat,
                                  name + " · ⚡ lectura rápida" + how, True, give_up=int(fps * 10))
        if not stat["hits"] and not DEC_CANCEL.is_set():
            windows = [(0.0, None)]                         # geometría desconocida: lector completo
        else:
            windows = []
            s = mgr.sessions.get(stat["fid"])
            if s and s.meta and not s.done_path and not DEC_CANCEL.is_set():
                if len(s.missing()) > s.recoverable_info()[1]:
                    windows = [(0.0, None)] if s.meta.get("subset") else _slow_windows(s, stat["part"], dur)
        for a, d in windows:
            if DEC_CANCEL.is_set():
                break
            info, frames = iter_video_frames(path, max_h, ss=a, t=d, hw=hw)
            yield from _read_pass(path, frames, (info[0], info[1], fps, int((d or dur) * fps)), decode_job,
                                  full_expected, workers, reg, stat,
                                  name + (f" · repasando {human_time(a)}" if d else " · lectura completa") + how, False)
        if DEC_CANCEL.is_set():
            yield "⛔ Lectura cancelada (lo recibido quedó guardado en la sesión)."
            break
        if stat["nf"] == 0:
            yield (f"❌ **Video {vi}/{len(paths)} terminado** sin fotogramas: FFmpeg no pudo decodificar "
                   f"`{os.path.basename(str(path))}` (¿códec AV1 sin soporte? Bajalo en H.264/VP9, ver README).")
            continue
        el = max(1e-6, time.time() - t0)
        yield (f"🎞️ **Video {vi}/{len(paths)} terminado** en {human_time(el)} ({dur / el:.1f}× la velocidad del "
               f"video) · QR leídos: {stat['qr']:,} · bloques nuevos: {stat['new']:,}")
    for s in list(mgr.sessions.values()):
        s.save(force=True)


# --------------------------------------------------------------------------------------
# Captura en vivo (cámara local / pantalla)
# --------------------------------------------------------------------------------------
class LiveCapture:
    def __init__(self, mgr):
        self.mgr = mgr
        self.thread = None
        self.stop_evt = threading.Event()
        self.preview = None
        self.info = ""
        self.running = False
        self.lock = threading.Lock()

    def start(self, source, cam_index=0, monitor=1, region="", workers=None):
        self.stop()
        self.stop_evt.clear()
        self.thread = threading.Thread(target=self._run, args=(source, int(cam_index or 0), int(monitor or 1),
                                                               region or "", int(workers or CPU)), daemon=True)
        self.running = True
        self.thread.start()

    def stop(self):
        self.stop_evt.set()
        if self.thread and self.thread.is_alive():
            self.thread.join(timeout=3)
        self.running = False

    def _grabber(self, source, cam_index, monitor, region):
        if source.startswith("Cámara"):
            backend = cv2.CAP_DSHOW if IS_WINDOWS else cv2.CAP_ANY
            cap = cv2.VideoCapture(cam_index, backend)
            if not cap.isOpened():
                cap = cv2.VideoCapture(cam_index)
            if not cap.isOpened():
                raise RuntimeError(f"No pude abrir la cámara {cam_index}.")
            cap.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*"MJPG"))   # 1080p a 30 fps en webcams USB
            cap.set(cv2.CAP_PROP_FRAME_WIDTH, 1920)
            cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 1080)
            cap.set(cv2.CAP_PROP_FPS, 30)

            def grab():
                ok, fr = cap.read()
                if not ok:
                    return None
                return cv2.cvtColor(fr, cv2.COLOR_BGR2GRAY)
            return grab, cap.release
        import mss
        sct = mss.mss()
        mons = sct.monitors
        mon = dict(mons[monitor] if monitor < len(mons) else mons[1 if len(mons) > 1 else 0])
        if region.strip():
            x, y, w, h = [int(v) for v in re.split(r"[,\s]+", region.strip())[:4]]
            mon = {"left": mon["left"] + x, "top": mon["top"] + y, "width": w, "height": h}

        def grab():
            img = np.asarray(sct.grab(mon))
            return cv2.cvtColor(img, cv2.COLOR_BGRA2GRAY)
        return grab, sct.close

    def _run(self, source, cam_index, monitor, region, workers):
        try:
            grab, release = self._grabber(source, cam_index, monitor, region)
        except Exception as e:
            self.info = f"❌ {e}"
            self.running = False
            return
        inflight = set()
        last_polys, last_prev = [], 0.0
        t0, n_grab, n_qr, n_new = time.time(), 0, 0, 0
        ex = ThreadPoolExecutor(max_workers=max(1, workers))
        min_dt = 1 / 30.0          # máx. ~30 capturas/s (la cámara ya limita sola; la pantalla no)
        last_grab = 0.0
        try:
            while not self.stop_evt.is_set():
                wait = min_dt - (time.time() - last_grab)
                if wait > 0 and source == "Pantalla":
                    time.sleep(wait)
                last_grab = time.time()
                fr = grab()
                if fr is None:
                    time.sleep(0.01)
                    continue
                n_grab += 1
                for f in [f for f in inflight if f.done()]:
                    inflight.discard(f)
                    try:
                        items, polys, n = f.result()
                    except Exception:
                        continue
                    n_qr += n
                    last_polys = polys
                    for it in items:
                        if self.mgr.ingest(it):
                            n_new += 1
                if len(inflight) < workers:
                    inflight.add(ex.submit(decode_job, [fr], self.mgr.expected_codes(1), True))
                now = time.time()
                if now - last_prev > 0.25:
                    last_prev = now
                    self._make_preview(fr, last_polys)
                    el = now - t0
                    self.info = (f"🔴 **Capturando** · {n_grab / max(el, 1e-6):.1f} fps · QR leídos: {n_qr:,} · "
                                 f"bloques nuevos: {n_new:,}")
                    s = self.mgr.sessions.get(self.mgr.current) if self.mgr.current else None
                    # Completo, o lo que falta se puede reconstruir con paridad → terminar
                    if s and not s.done_path and s.total and (
                            s.is_complete() or len(s.missing()) == s.recoverable_info()[1]):
                        s.finalize()
                        if s.done_path:
                            self.info = "✅ ¡Completo! Captura detenida automáticamente."
                            break
                if len(inflight) >= workers:
                    time.sleep(0.003)
        except Exception as e:
            self.info = f"❌ Error de captura: {e}"
            traceback.print_exc()
        finally:
            ex.shutdown(wait=False, cancel_futures=True)
            try:
                release()
            except Exception:
                pass
            for s in list(self.mgr.sessions.values()):
                s.save(force=True)
            self.running = False

    def _make_preview(self, gray, polys):
        h, w = gray.shape[:2]
        sc = 640 / max(w, 1)
        small = cv2.resize(gray, (640, max(1, int(h * sc))), interpolation=cv2.INTER_AREA)
        rgb = cv2.cvtColor(small, cv2.COLOR_GRAY2RGB)
        for pts in polys or []:
            p = (np.array(pts, dtype=np.float32) * sc).astype(np.int32)
            cv2.polylines(rgb, [p], True, (40, 200, 90), 3)
        with self.lock:
            self.preview = rgb


LIVE = None


# --------------------------------------------------------------------------------------
# Visualización del estado
# --------------------------------------------------------------------------------------
def block_map_image(s: Session, width=800):
    if s is None or s.recv is None:
        img = np.full((40, width, 3), 235, np.uint8)
        return img
    N = len(s.recv)
    per_row = 50 if N <= 2500 else 400
    max_rows = 200
    bins = min(N, per_row * max_rows)
    got = (s.recv > 0).astype(np.float32)
    edges = np.linspace(0, N, bins + 1).astype(np.int64)
    edges[-1] = N
    starts = edges[:-1]
    counts = np.maximum(np.diff(edges), 1)
    frac = np.add.reduceat(got, starts) / counts
    rec = np.add.reduceat((s.recv == 2).astype(np.float32), starts) > 0
    rows = math.ceil(bins / per_row)
    grid = np.full(rows * per_row, -1.0, np.float32)
    grid[:bins] = frac
    recg = np.zeros(rows * per_row, bool)
    recg[:bins] = rec
    red = np.array([215, 60, 60], np.float32)
    green = np.array([45, 170, 90], np.float32)
    rgb = red[None, :] * (1 - grid[:, None]) + green[None, :] * grid[:, None]
    rgb[recg] = [230, 180, 40]
    rgb[grid < 0] = [235, 235, 235]
    img = rgb.reshape(rows, per_row, 3).astype(np.uint8)
    cell = max(1, width // per_row)
    img = cv2.resize(img, (per_row * cell, rows * cell), interpolation=cv2.INTER_NEAREST)
    if cell >= 6:
        img[::cell, :, :] = 255
        img[:, ::cell, :] = 255
    return img


def session_status(s: Session):
    if s is None:
        return ("_Todavía no hay ninguna recepción. Procesá un video o iniciá la captura en vivo._", "", "")
    with s.lock:
        name = (s.meta or {}).get("name", "(esperando metadatos…)")
        size = (s.meta or {}).get("size")
        got = s.received_count()
        T = s.total or 0
        pct = 100 * got / T if T else 0
        rec, rec_blocks = s.recoverable_info() if not s.done_path else ([], 0)
        miss = s.missing()
        lines = [f"### {name}",
                 f"**ID:** `{s.fid}`" + (f" · **Tamaño:** {human_bytes(size)}" if size else ""),
                 f"**Bloques:** {got:,} / {T:,} ({pct:.2f} %)" + (f" · **Faltan:** {len(miss):,}" if T else ""),
                 f"Paridad recibida: {s.stats['paridad']:,} · recuperables ahora: {rec_blocks:,} · "
                 f"recuperados: {s.stats['recuperados']:,} · duplicados: {s.stats['duplicados']:,} · "
                 f"corruptos descartados: {s.stats['corruptos']:,}"]
        if s.done_path:
            lines.append(f"\n{s.message}  \n📁 `{s.done_path}`")
        elif T and len(miss) - rec_blocks <= 0:
            lines.append("\n🟡 **Se puede completar con paridad:** tocá «Reconstruir / verificar».")
        elif s.message:
            lines.append(f"\n{s.message}")
        token, locs = "", ""
        if T and len(miss) and not s.done_path and s.cb:
            # Los bloques que la paridad ya puede recuperar no hace falta reenviarlos
            need = miss
            if rec and s.rs:
                rec_groups = np.zeros(rs_group_count(s.rs, T), bool)
                rec_groups[rec] = True
                need = miss[~rec_groups[s.group_of(miss)]]
            if len(need):
                rng = format_ranges(need)
                token = f"QRV:{s.fid}:{s.cb}:{rng}" if len(rng) < 20000 else \
                    "(Faltan demasiados bloques para un reenvío parcial: volvé a procesar el video completo.)"
                if s.meta and not s.meta.get("subset"):
                    out = []
                    for part in rng.split(",")[:12]:
                        a = int(part.split("-")[0])
                        loc = block_location(s.meta, a)
                        if loc:
                            out.append(f"- Bloques **{part}** → parte {loc[0]}, minuto **{human_time(loc[1])}**")
                    if out:
                        locs = "**Dónde están los faltantes en el video original:**\n" + "\n".join(out)
                        if rng.count(",") >= 12:
                            locs += "\n- …"
        return "\n".join(lines), token, locs


# --------------------------------------------------------------------------------------
# Panel (dashboard)
# --------------------------------------------------------------------------------------
REPO_URL = os.environ.get("DV_REPO_URL", "https://github.com/maxperdomodigiglio/decodificador-video")
WEB_DECODER_URL = os.environ.get("DV_WEB_URL", "https://maxperdomodigiglio.github.io/decodificador-video/")
_ENCODERS = None


def available_encoders():
    """Codificadores de FFmpeg relevantes (se consulta una sola vez)."""
    global _ENCODERS
    if _ENCODERS is None:
        try:
            out = subprocess.run([ffmpeg_exe(), "-hide_banner", "-encoders"], capture_output=True, text=True,
                                 errors="replace", creationflags=NO_WINDOW).stdout
            _ENCODERS = [e for e in ("libx264", "h264_nvenc", "h264_qsv", "h264_amf",
                                         "h264_videotoolbox") if re.search(rf"\s{e}\s", out)]
        except Exception:
            _ENCODERS = []
    return _ENCODERS


def _fmt_date(ts):
    return datetime.fromtimestamp(ts).strftime("%d/%m/%Y %H:%M")


def _list_files(folder: Path, exts=None, limit=100):
    out = []
    for p in folder.iterdir() if folder.exists() else []:
        if p.is_file() and not p.name.startswith(".") and not p.name.endswith((".log", ".png")):
            if exts and p.suffix.lower() not in exts:
                continue
            st = p.stat()
            out.append((st.st_mtime, p.name, st.st_size))
    out.sort(reverse=True)
    return out[:limit]


def session_rows(mgr):
    rows = []
    for fid, s in sorted(mgr.sessions.items(), key=lambda kv: -_safe_mtime(kv[1].dir / "estado.json")):
        with s.lock:
            name = (s.meta or {}).get("name", "(esperando metadatos)")
            size = (s.meta or {}).get("size")
            T = s.total or 0
            got = s.received_count()
            miss = T - got if T else 0
            rec = s.recoverable_info()[1] if (T and not s.done_path) else 0
            if s.done_path:
                estado = "✅ Completo y verificado" if s.verified else "✅ Completo (sin verificar)"
            elif s.verified is False:
                estado = "❌ SHA-256 no coincide"
            elif T and miss <= rec:
                estado = "🟡 Se completa con paridad"
            elif s.meta is None:
                estado = "⏳ En curso · sin metadatos"
            else:
                estado = "⏳ En curso"
            rows.append([fid, name, human_bytes(size) if size else "—",
                         f"{100 * got / T:.1f} % ({got:,}/{T:,})" if T else "—",
                         f"{miss:,}", f"{rec:,}", estado,
                         _fmt_date(_safe_mtime(s.dir / "estado.json")) if (s.dir / "estado.json").exists() else "—"])
    return rows


def _inside(path, folder):
    """True si 'path' está dentro de 'folder' (Gradio solo sirve archivos de carpetas permitidas)."""
    try:
        return Path(path).resolve().is_relative_to(Path(folder).resolve())
    except Exception:
        return False


def _safe_mtime(p):
    try:
        return os.path.getmtime(p)
    except Exception:
        return 0


def dashboard_snapshot(mgr):
    """Devuelve (html_resumen, filas_recepciones, filas_videos, filas_recibidos)."""
    srows = session_rows(mgr)
    vids = _list_files(OUT_DIR, {".mp4"})
    recv = _list_files(RECV_DIR)
    active = sum(1 for r in srows if r[6].startswith(("⏳", "🟡")))
    done = sum(1 for r in srows if r[6].startswith("✅"))
    try:
        free = shutil.disk_usage(DATA_DIR).free
    except Exception:
        free = 0
    vids_size = sum(v[2] for v in vids)
    encs = available_encoders()
    cards = [
        ("Recepciones en curso", f"{active}"),
        ("Archivos reconstruidos", f"{done}"),
        ("Videos generados", f"{len(vids)} · {human_bytes(vids_size)}"),
        ("Espacio libre en disco", human_bytes(free)),
    ]
    items = "".join(
        f'<div class="dv-card" role="group" aria-label="{lbl}: {val}">'
        f'<span class="dv-num">{val}</span><span class="dv-lbl">{lbl}</span></div>' for lbl, val in cards)
    gpu = "✅ NVENC disponible (elegilo en Ajustes avanzados)" if "h264_nvenc" in encs else "NVENC no disponible"
    html = (f'<section class="dv-cards" aria-label="Resumen">{items}</section>'
            f'<p class="dv-sys">Carpeta de datos: <code>{DATA_DIR}</code> · Codificadores: '
            f'{", ".join(encs) or "?"} · {gpu}</p>')
    vrows = [[n, human_bytes(sz), _fmt_date(t)] for t, n, sz in vids]
    rrows = [[n, human_bytes(sz), _fmt_date(t)] for t, n, sz in recv]
    return html, srows, vrows, rrows


# --------------------------------------------------------------------------------------
# Interfaz Gradio
# --------------------------------------------------------------------------------------
def build_ui():
    import gradio as gr
    import inspect

    def tb_copy_kwargs():
        params = inspect.signature(gr.Textbox.__init__).parameters
        if "buttons" in params:
            return {"buttons": ["copy"]}
        if "show_copy_button" in params:
            return {"show_copy_button": True}
        return {}

    def settings_from(res, fps, rep, grid, mp, align, version, ecc, quiet, parity, interleave, crf, preset, codec,
                      max_min, workers, compress=True):
        W, H = RESOLUTIONS.get(res, (1920, 1080))
        c, r = GRIDS.get(grid, (2, 1))
        return EncodeSettings(width=W, height=H, fps=int(fps), rep=int(rep), cols=c, rows=r, module_px=int(mp),
                              align=bool(align), version=int(version or 0),
                              ecc=str(ecc), quiet=int(quiet), parity=int(parity), interleave=int(interleave),
                              crf=int(crf), preset=str(preset),
                              codec="h264_nvenc" if "nvenc" in str(codec) else "libx264" if "libx264" in str(codec)
                              else "auto", max_min=float(max_min or 0), workers=int(workers), compress=bool(compress))

    def pick_source(file_obj, path_txt):
        p = (path_txt or "").strip().strip('"')
        if p:
            if not os.path.isfile(p):
                raise gr.Error(f"No existe el archivo: {p}")
            return p
        if file_obj:
            return file_obj if isinstance(file_obj, str) else getattr(file_obj, "name", None)
        return None

    def estimate(file_obj, path_txt, subset, *adv):
        try:
            src = pick_source(file_obj, path_txt)
        except Exception as e:
            return f"⚠️ {e}"
        s = settings_from(*adv)
        if not src:
            size = 100 * 1024 * 1024
            head = "_Sin archivo elegido: estimación para **100 MB**._  \n"
        else:
            size = os.path.getsize(src)
            head = f"**{os.path.basename(src)}** · {human_bytes(size)}  \n"
        if src and s.compress and not (subset or "").strip():
            q = compress_ratio(src)
            if q < 0.92:
                size = max(1, int(size * q))
                head += f"Comprimido viaja como ≈ **{human_bytes(size)}** ({100 * (1 - q):.0f} % menos)  \n"
        try:
            forced, n_sub = None, None
            spec = (subset or "").strip()
            if spec:
                m = re.match(r"^\s*QRV:([0-9A-F]{8}):(\d+):(.*)$", spec, re.S)
                if m:
                    forced, spec = int(m.group(2)), m.group(3)
                n_sub = len(parse_ranges(spec))
            p = make_plan(size, s, forced_cb=forced, subset_count=n_sub)
        except Exception as e:
            return head + f"⚠️ {e}"
        qrs = p.per_frame * s.fps / s.rep
        warn = ""
        if p.module_px % 8 or not s.align:
            warn = ("\n\n⚠️ Para YouTube usá **8 o 16 px por módulo alineados**: con otros valores la "
                    "recompresión rompe los QR mucho antes (en las pruebas, 6 px → 10 % leído; 8 px → 100 %).")
        elif s.rep == 1:
            warn = ("\n\n⚡ **Turbo:** un QR distinto en cada cuadro. Descargalo o miralo en **1080p o más** (no en 720p)"
                    " y esperá a que YouTube termine de procesar la calidad alta. Si faltan bloques, usá el perfil normal.")
        if p.parts == 1 and p.duration_s > 12 * 3600 - 60:
            warn += "\n\n⚠️ Supera las 12 h que permite YouTube: poné «Máx. minutos por video» en 690."
        return (head +
                f"Bloque: **{p.cb} B** por QR · QR versión **{p.version}-{s.ecc}** · **{p.module_px} px/módulo**  \n"
                f"{qrs:.1f} QR distintos/seg → **{human_bytes(p.rate_Bps)}/s útiles** "
                f"(≈ {human_bytes(p.rate_Bps * 3600)}/hora)  \n"
                f"Bloques: {p.total:,} + {p.n_parity:,} de paridad · "
                f"**Duración: {human_time(p.duration_s)}** en **{p.parts}** video(s)" + warn)

    def apply_profile(name):
        p = PROFILES.get(name)
        if not p:
            return [gr.update()] * 11
        return [_res_label(p["res"]), p["fps"], p["rep"], p["grid"], p["mp"], p["version"], p["ecc"],
                p["quiet"], p["parity"], p["crf"], p["max_min"]]

    def run_encode(file_obj, path_txt, subset, *adv):
        src = pick_source(file_obj, path_txt)
        if not src:
            raise gr.Error("Elegí un archivo o pegá su ruta.")
        s = settings_from(*adv)
        try:
            for md, files, prev in encode_file(src, s, subset):
                small = [f for f in (files or []) if os.path.getsize(f) <= MAX_UI_FILE]
                yield md, (small or None), prev
        except Exception as e:
            traceback.print_exc()
            raise gr.Error(str(e))

    def run_decode(files, paths_txt, max_h, workers):
        paths = []
        for f in files or []:
            paths.append(f if isinstance(f, str) else getattr(f, "name", None))
        for line in (paths_txt or "").splitlines():
            line = line.strip().strip('"')
            if line:
                if not os.path.isfile(line):
                    raise gr.Error(f"No existe: {line}")
                paths.append(line)
        paths = [p for p in paths if p]
        if not paths:
            raise gr.Error("Subí un video o pegá la ruta.")
        mh = None if max_h == "Original" else int(max_h)
        log = []
        try:
            for msg in decode_videos(paths, mh, workers):
                yield "\n\n".join(log + [msg])
                if "terminado" in msg or "cancelada" in msg:
                    log.append(msg)
        except Exception as e:
            traceback.print_exc()
            raise gr.Error(str(e))
        s = MANAGER.sessions.get(MANAGER.current) if MANAGER.current else None
        if s and not s.done_path:
            ok, _ = s.finalize()
        yield "\n\n".join(log) + "\n\n✔️ Lectura terminada. Mirá el panel de la derecha."

    def current_session():
        return MANAGER.sessions.get(MANAGER.current) if MANAGER.current else None

    last_seen = {"key": None}

    def refresh(force=False):
        s = current_session()
        key = (MANAGER.current, s.version if s else -1, MANAGER.version)
        live_img = None
        live_info = LIVE.info if LIVE else ""
        if LIVE and LIVE.preview is not None:
            with LIVE.lock:
                live_img = LIVE.preview
        if not force and key == last_seen["key"]:
            return gr.skip(), gr.skip(), gr.skip(), gr.skip(), (live_img if live_img is not None else gr.skip()), \
                live_info, gr.skip()
        last_seen["key"] = key
        md, token, locs = session_status(s)
        out_file = s.done_path if (s and s.done_path and os.path.exists(s.done_path)
                                   and os.path.getsize(s.done_path) <= MAX_UI_FILE
                                   and _inside(s.done_path, RECV_DIR)) else None
        dd = gr.update(choices=MANAGER.choices(), value=MANAGER.current)
        return md, block_map_image(s), token, locs, (live_img if live_img is not None else gr.skip()), \
            live_info, out_file, dd

    def refresh_tick():
        r = refresh(False)
        return r[:7]

    def refresh_full():
        return refresh(True)

    def select_session(fid):
        if fid and fid in MANAGER.sessions:
            MANAGER.current = fid
        return refresh(True)

    def rebuild():
        s = current_session()
        if not s:
            raise gr.Error("No hay sesión activa.")
        ok, path = s.finalize()
        if not ok:
            gr.Warning(s.message or "Todavía faltan bloques.")
        return refresh(True)

    def delete_session(fid):
        if fid:
            MANAGER.delete(fid)
        return refresh(True)

    def live_start(src, cam, mon, region, workers):
        LIVE.start(src, cam, mon, region, workers)
        return "🔴 Iniciando captura…"

    def live_stop():
        LIVE.stop()
        return "⏹️ Captura detenida."

    def on_webcam(frame):
        if frame is None:
            return
        g = cv2.cvtColor(np.asarray(frame), cv2.COLOR_RGB2GRAY) if np.asarray(frame).ndim == 3 else np.asarray(frame)
        items, _, _ = decode_job([g], MANAGER.expected_codes(1), True)
        for it in items:
            MANAGER.ingest(it)
        s = current_session()
        if s and s.is_complete() and not s.done_path:
            s.finalize()

    css = """
    .qv-title h1 {margin-bottom: 0}
    .qv-small {font-size: 0.95em}
    /* Foco visible para navegar con teclado */
    :focus-visible {outline: 3px solid #f59e0b !important; outline-offset: 2px !important}
    .dv-cards {display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; margin: 4px 0 8px}
    .dv-card {border: 1px solid var(--border-color-primary); border-radius: 12px; padding: 14px 16px;
              background: var(--block-background-fill)}
    .dv-num {display: block; font-size: 1.7rem; font-weight: 700; color: var(--body-text-color); line-height: 1.2}
    .dv-lbl {display: block; margin-top: 4px; color: var(--body-text-color)}
    .dv-sys {margin: 6px 2px; color: var(--body-text-color)}
    """
    blocks_kw = {"title": "Decodificador de video"}
    launch_kw = {}
    try:
        # Tema con contraste AA: etiquetas y botones más oscuros que el default, texto más grande
        theme = gr.themes.Soft(primary_hue="emerald", secondary_hue="slate",
                               text_size=gr.themes.sizes.text_lg).set(
            button_primary_background_fill="*primary_700", button_primary_background_fill_hover="*primary_800",
            button_primary_background_fill_dark="*primary_700",
            block_label_text_color="*primary_800", block_label_background_fill="*primary_50",
            block_label_text_color_dark="*primary_100", block_label_background_fill_dark="*primary_900",
            block_title_text_color="*primary_800", body_text_color_subdued="*neutral_600",
            link_text_color="*primary_700")
    except Exception:
        theme = None
    if "theme" in inspect.signature(gr.Blocks.launch).parameters:
        launch_kw.update(theme=theme, css=css)
    else:
        blocks_kw.update(theme=theme, css=css)

    with gr.Blocks(**blocks_kw) as demo:
        gr.Markdown("# 📼 Decodificador de video\nTransferí archivos de cualquier tamaño convirtiéndolos en un "
                    "**video de códigos QR** (apto YouTube) y reconstruilos **verificados con SHA-256** desde el "
                    "video, una cámara o la pantalla.", elem_classes=["qv-title"])
        adv_inputs = []
        with gr.Tab("📊 Panel"):
            panel_cards = gr.HTML()
            with gr.Row():
                btn_panel_ref = gr.Button("🔄 Actualizar panel", scale=1)
                btn_panel_out = gr.Button("📂 Videos generados", scale=1)
                btn_panel_recv = gr.Button("📂 Archivos recibidos", scale=1)
            gr.Markdown(f"🌐 **Decodificador web** (sin instalar nada, también en el celu): "
                        f"[{WEB_DECODER_URL}]({WEB_DECODER_URL}) · Código: [{REPO_URL}]({REPO_URL})")
            gr.Markdown("### Recepciones")
            tbl_sess = gr.Dataframe(headers=["ID", "Archivo", "Tamaño", "Progreso", "Faltan", "Recuperables",
                                             "Estado", "Última actividad"],
                                    datatype=["str"] * 8, interactive=False, wrap=True,
                                    label="Recepciones (cada archivo que se está recibiendo o ya se reconstruyó)")
            with gr.Row():
                with gr.Column():
                    gr.Markdown("### Videos generados")
                    tbl_vids = gr.Dataframe(headers=["Video", "Tamaño", "Creado"], datatype=["str"] * 3, column_widths=["56%", "18%", "26%"],
                                            interactive=False, wrap=True, label="Videos QR en la carpeta salidas")
                with gr.Column():
                    gr.Markdown("### Archivos recibidos")
                    tbl_recv = gr.Dataframe(headers=["Archivo", "Tamaño", "Recibido"], datatype=["str"] * 3, column_widths=["56%", "18%", "26%"],
                                            interactive=False, wrap=True, label="Archivos en la carpeta recibidos")
        with gr.Tab("📤 Codificar a Video QR"):
            with gr.Row():
                with gr.Column(scale=3):
                    enc_file = gr.File(label="Archivo a enviar (ZIP, MOV, ISO, lo que sea)", type="filepath")
                    enc_path = gr.Textbox(label="…o ruta local del archivo (recomendado para archivos grandes: no se copia)",
                                          placeholder=r"C:\Users\vos\Downloads\archivo.zip")
                    profile = gr.Dropdown(list(PROFILES), value=DEFAULT_PROFILE, label="Perfil")
                    P = PROFILES[DEFAULT_PROFILE]
                    with gr.Accordion("Ajustes avanzados", open=False):
                        with gr.Row():
                            res = gr.Dropdown(list(RESOLUTIONS), value=_res_label(P["res"]), label="Resolución")
                            fps = gr.Slider(5, 60, value=P["fps"], step=1, label="FPS del video")
                            rep = gr.Slider(1, 6, value=P["rep"], step=1,
                                            label="Repeticiones de cada QR (fotogramas)")
                        with gr.Row():
                            grid = gr.Radio(list(GRIDS), value=P["grid"], label="QR por fotograma (grilla)")
                            mp = gr.Dropdown([4, 5, 6, 8, 10, 12, 16], value=P["mp"],
                                             label="Píxeles por módulo (8 o 16 = ideal para YouTube)")
                            align = gr.Checkbox(value=True, label="Alinear a la grilla 8×8 del códec")
                        with gr.Row():
                            version = gr.Slider(0, 40, value=P["version"], step=1,
                                                label="Versión QR (0 = automática: la más densa que entra)")
                            ecc = gr.Radio(["L", "M", "Q", "H"], value=P["ecc"], label="Corrección de errores")
                        with gr.Row():
                            quiet = gr.Slider(2, 12, value=P["quiet"], step=1, label="Zona blanca (módulos)")
                            parity = gr.Slider(0, 50, value=P["parity"], step=1,
                                               label="Paridad Reed-Solomon: 1 bloque cada N (0 = sin paridad, mín. 4)")
                            interleave = gr.Slider(1, 8, value=4, step=1,
                                                   label="Intercalado RS (multiplica la ráfaga recuperable)")
                        with gr.Row():
                            crf = gr.Slider(0, 30, value=P["crf"], step=1, label="Calidad CRF/QP (menor = mejor)")
                        with gr.Row():
                            preset = gr.Dropdown(["turbo", "ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow"],
                                                 value="turbo", label="Preset x264")
                            codec = gr.Radio(["Automático (el más rápido de esta PC)", "libx264 (CPU)",
                                              "h264_nvenc (GPU NVIDIA)"],
                                             value="Automático (el más rápido de esta PC)",
                                             label="Codificador")
                            max_min = gr.Number(value=P["max_min"], label="Máx. minutos por video (0 = sin límite)")
                            workers = gr.Slider(1, max(1, CPU), value=max(1, CPU - 1), step=1,
                                                label="Procesos en paralelo")
                    compress = gr.Checkbox(value=True, label="Comprimir antes si el archivo se achica "
                                           "(video más corto; no cambia nada en ZIP, fotos o videos)")
                    subset = gr.Textbox(label="Reenviar SOLO bloques faltantes (opcional)", lines=2,
                                        placeholder="Pegá acá el código QRV:… que te da el receptor, o rangos tipo 120-140,377")
                    est_md = gr.Markdown()
                    with gr.Row():
                        btn_enc = gr.Button("🎬 Generar video QR", variant="primary")
                        btn_enc_cancel = gr.Button("⛔ Cancelar")
                with gr.Column(scale=2):
                    enc_status = gr.Markdown("_Elegí un archivo y tocá «Generar video QR»._")
                    enc_prev = gr.Image(label="Vista previa de un fotograma", type="filepath", height=300)
                    enc_out = gr.File(label="Video(s) generado(s) (los de más de 500 MB, solo en la carpeta)",
                                      file_count="multiple")
                    btn_open_out = gr.Button("📂 Abrir carpeta de videos")
            adv_inputs = [res, fps, rep, grid, mp, align, version, ecc, quiet, parity, interleave, crf, preset, codec,
                          max_min, workers, compress]

        with gr.Tab("📥 Decodificar desde Video/Cámara"):
            with gr.Row():
                with gr.Column(scale=3):
                    with gr.Tabs():
                        with gr.Tab("🎞️ Archivo de video"):
                            dec_files = gr.File(label="Video(s) descargados (MP4, WEBM, MKV…) — podés subir varias partes",
                                                file_count="multiple", type="filepath")
                            dec_paths = gr.Textbox(label="…o rutas locales (una por línea)", lines=2,
                                                   placeholder=r"C:\Users\vos\Videos\mi_video_qr.mp4")
                            with gr.Row():
                                dec_h = gr.Dropdown(["Original", "1080", "720"], value="Original",
                                                    label="Resolución de análisis")
                                dec_workers = gr.Slider(1, max(1, CPU), value=max(1, CPU), step=1,
                                                        label="Hilos de lectura")
                            with gr.Row():
                                btn_dec = gr.Button("🔍 Leer video(s)", variant="primary")
                                btn_dec_cancel = gr.Button("⛔ Cancelar")
                            dec_log = gr.Markdown()
                        with gr.Tab("📷 Cámara / Pantalla en vivo"):
                            gr.Markdown("Reproducí el video QR en otro dispositivo y apuntale la cámara, o capturá la "
                                        "pantalla donde se reproduce. Los bloques se acumulan: si falta algo, buscá "
                                        "el minuto indicado a la derecha y volvé a pasarlo.", elem_classes=["qv-small"])
                            with gr.Row():
                                live_src = gr.Radio(["Cámara local", "Pantalla"], value="Cámara local", label="Fuente")
                                cam_idx = gr.Number(value=0, precision=0, label="Nº de cámara")
                                mon_idx = gr.Number(value=1, precision=0, label="Nº de monitor")
                            region = gr.Textbox(label="Región de pantalla (opcional): x, y, ancho, alto",
                                                placeholder="0, 0, 1920, 1080")
                            with gr.Row():
                                btn_live = gr.Button("▶️ Iniciar captura", variant="primary")
                                btn_live_stop = gr.Button("⏹️ Detener")
                            live_info = gr.Markdown()
                            live_prev = gr.Image(label="Vista en vivo (verde = QR leído)", height=320)
                            with gr.Accordion("Alternativa: webcam del navegador (más lenta)", open=False):
                                webcam = gr.Image(sources=["webcam"], streaming=True, label="Webcam del navegador")
                with gr.Column(scale=2):
                    with gr.Row():
                        sess_dd = gr.Dropdown(choices=MANAGER.choices(), value=MANAGER.current,
                                              label="Recepción (sesión)", scale=4)
                        btn_ref = gr.Button("🔄", scale=1, min_width=40)
                    status_md = gr.Markdown()
                    block_img = gr.Image(label="Mapa de bloques (verde recibido · rojo falta · amarillo recuperado)",
                                         height=240)
                    missing_tb = gr.Textbox(label="Código de bloques faltantes → pegalo en «Reenviar SOLO bloques» del emisor",
                                            lines=3, **tb_copy_kwargs())
                    locs_md = gr.Markdown()
                    with gr.Row():
                        btn_rebuild = gr.Button("🧩 Reconstruir / verificar", variant="primary")
                        btn_del = gr.Button("🗑️ Borrar sesión")
                    out_file = gr.File(label="Archivo reconstruido (si pesa más de 500 MB, abrilo desde la carpeta)")
                    btn_open_recv = gr.Button("📂 Abrir carpeta de recibidos")

        # ---- eventos: codificar ----
        est_inputs = [enc_file, enc_path, subset] + adv_inputs
        gr.on([c.change for c in [enc_file, enc_path, subset] + adv_inputs], estimate, est_inputs, est_md,
              show_progress="hidden")
        btn_open_out.click(lambda: open_folder(OUT_DIR), None, None)
        btn_open_recv.click(lambda: open_folder(RECV_DIR), None, None)
        profile.change(apply_profile, profile, [res, fps, rep, grid, mp, version, ecc, quiet, parity, crf, max_min])
        enc_evt = btn_enc.click(run_encode, est_inputs, [enc_status, enc_out, enc_prev])
        btn_enc_cancel.click(lambda: ENC_CANCEL.set(), None, None, cancels=[enc_evt])

        # ---- eventos: decodificar ----
        full_outputs = [status_md, block_img, missing_tb, locs_md, live_prev, live_info, out_file, sess_dd]
        dec_evt = btn_dec.click(run_decode, [dec_files, dec_paths, dec_h, dec_workers], dec_log)
        dec_evt.then(refresh_full, None, full_outputs)
        btn_dec_cancel.click(lambda: DEC_CANCEL.set(), None, None, cancels=[dec_evt])
        btn_live.click(live_start, [live_src, cam_idx, mon_idx, region, dec_workers], live_info)
        btn_live_stop.click(live_stop, None, live_info)
        try:
            webcam.stream(on_webcam, webcam, None, stream_every=0.15, time_limit=3600, concurrency_limit=4,
                          show_progress="hidden")
        except TypeError:
            webcam.stream(on_webcam, webcam, None)
        btn_ref.click(refresh_full, None, full_outputs)
        sess_dd.input(select_session, sess_dd, full_outputs)
        btn_rebuild.click(rebuild, None, full_outputs)
        btn_del.click(delete_session, sess_dd, full_outputs)

        # ---- eventos: panel ----
        panel_seen = {"key": None}

        def panel_refresh(force=False):
            key = (MANAGER.version, tuple((f, s.version) for f, s in MANAGER.sessions.items()),
                   _safe_mtime(OUT_DIR), _safe_mtime(RECV_DIR), len(list(OUT_DIR.glob("*.mp4"))))
            if not force and key == panel_seen["key"]:
                return gr.skip(), gr.skip(), gr.skip(), gr.skip()
            panel_seen["key"] = key
            return dashboard_snapshot(MANAGER)

        panel_outputs = [panel_cards, tbl_sess, tbl_vids, tbl_recv]
        btn_panel_ref.click(lambda: panel_refresh(True), None, panel_outputs)
        btn_panel_out.click(lambda: open_folder(OUT_DIR), None, None)
        btn_panel_recv.click(lambda: open_folder(RECV_DIR), None, None)
        demo.load(lambda: panel_refresh(True), None, panel_outputs)
        panel_timer = gr.Timer(4.0)
        panel_timer.tick(lambda: panel_refresh(False), None, panel_outputs, show_progress="hidden")

        timer = gr.Timer(1.0)
        timer.tick(refresh_tick, None, full_outputs[:7], show_progress="hidden")
        demo.load(refresh_full, None, full_outputs)
        demo.load(estimate, est_inputs, est_md)

    return demo, launch_kw


def main():
    global MANAGER, LIVE
    try:  # que Pinokio vea la URL apenas Gradio la imprime
        sys.stdout.reconfigure(line_buffering=True)
    except Exception:
        pass
    ap = argparse.ArgumentParser(description="Decodificador de video")
    ap.add_argument("--host", default=os.environ.get("DV_HOST", "127.0.0.1"))
    ap.add_argument("--port", type=int, default=int(os.environ.get("DV_PORT", "0") or 0))
    ap.add_argument("--share", action="store_true")
    args = ap.parse_args()

    print(f"[Decodificador] FFmpeg: {ffmpeg_exe()}")
    try:
        from importlib.metadata import version as _pkg_version
        zxv = _pkg_version("zxing-cpp")
    except Exception:
        zxv = ""
    print(f"[Decodificador] Lector QR: {'zxing-cpp ' + zxv if zxingcpp else 'OpenCV'}"
          f" · Generador: {'zxing-cpp' if _ZX_CAN_WRITE else 'segno'} · CPUs: {CPU}")
    MANAGER = SessionManager()
    LIVE = LiveCapture(MANAGER)
    demo, launch_kw = build_ui()
    demo.queue(default_concurrency_limit=4)
    demo.launch(server_name=args.host, server_port=args.port or None, share=args.share,
                allowed_paths=[str(OUT_DIR), str(RECV_DIR)], inbrowser=False, **launch_kw)


if __name__ == "__main__":
    main()
