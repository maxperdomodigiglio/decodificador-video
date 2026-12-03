"""Regulador de intensidad: que la PC no se apague de golpe en los trabajos largos (el mismo archivo en todas las apps).

Una notebook con la placa de video y el procesador al máximo durante mucho tiempo puede llegar al límite de
temperatura o de consumo y apagarse. El regulador:
  - mide la placa NVIDIA (temperatura, uso y potencia: con NVML si está instalado, si no con nvidia-smi, que viene
    con el driver) y el uso del procesador;
  - si se acercan al límite, baja el "ciclo de trabajo" metiendo pausas cortas: Regulador.paso() dentro del bucle
    de trabajo, o Supervisor, que pausa por instantes un proceso aparte (como el botón Pausar, pero cortito);
  - cuando se enfría, vuelve de a poco a la velocidad máxima;
  - mientras hay trabajo, Windows no suspende la PC por inactividad.
Límites: GPU 80 °C (o 8 °C debajo de su umbral de frenado), 95 % de uso, 92 % de su potencia; procesador 92 %.
Sin placa NVIDIA regula solo por el procesador. REGULADOR=0 en el entorno lo apaga.
"""
import os
import re
import shutil
import subprocess
import threading
import time

TEMP_GPU = 80      # °C de la placa (o 8 °C debajo del umbral en que se frena sola, si es menor)
USO_GPU = 95       # % de uso de la placa que no se pasa (lejos del 98-100 %)
POT_GPU = 0.92     # fracción de su límite de potencia
USO_CPU = 92       # % de uso total del procesador
CICLO_MIN = 0.3    # como mucho frena al 30 % de la velocidad
DESPIERTA_CADA = 30.0
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def apagado():
    return os.environ.get("REGULADOR", "1") == "0"


def mantener_despierta():
    """Windows: reinicia el contador de inactividad para que la PC no se suspenda (la pantalla se puede apagar)."""
    if os.name == "nt":
        try:
            import ctypes
            ctypes.windll.kernel32.SetThreadExecutionState(0x00000001)  # ES_SYSTEM_REQUIRED
        except Exception:
            pass


def _nvidia_smi():
    cands = [shutil.which("nvidia-smi")]
    if os.name == "nt":
        sr = os.environ.get("SystemRoot", r"C:\Windows")
        cands += [os.path.join(sr, "System32", "nvidia-smi.exe"), os.path.join(sr, "Sysnative", "nvidia-smi.exe"),
                  os.path.join(os.environ.get("ProgramW6432", r"C:\Program Files"), "NVIDIA Corporation", "NVSMI",
                               "nvidia-smi.exe")]
    for c in cands:
        if c and os.path.exists(c):
            return c
    return None


def _num(x):
    try:
        return float(x)
    except (TypeError, ValueError):
        return None


class _Placa:
    """Lecturas de la placa NVIDIA. Con NVML lee al momento; con nvidia-smi deja un proceso que informa cada segundo
    (se cierra solo si nadie lo consulta por un rato)."""

    def __init__(self):
        self.nv = self.h = None
        self.umbral = None
        self.lim = None
        self.smi = None
        self.proc = None
        self.ult = None
        self.consulta = 0.0
        self.lock = threading.Lock()
        try:
            import pynvml as nv
            nv.nvmlInit()
            self.h = nv.nvmlDeviceGetHandleByIndex(0)
            self.nv = nv
        except Exception:
            self.nv = None
        if self.nv is not None:
            try:
                self.umbral = _num(self.nv.nvmlDeviceGetTemperatureThreshold(self.h,
                                                                             self.nv.NVML_TEMPERATURE_THRESHOLD_SLOWDOWN))
            except Exception:
                pass
            try:
                self.lim = self.nv.nvmlDeviceGetEnforcedPowerLimit(self.h) / 1000.0
            except Exception:
                pass
            return
        self.smi = _nvidia_smi()
        if self.smi:
            try:
                r = subprocess.run([self.smi, "-q", "-d", "TEMPERATURE"], capture_output=True, text=True, timeout=10,
                                   creationflags=_NO_WINDOW)
                m = re.search(r"Slowdown Temp\w*\s*:\s*(\d+)", r.stdout or "")
                self.umbral = _num(m.group(1)) if m else None
            except Exception:
                self.smi = None

    @property
    def hay(self):
        return self.nv is not None or self.smi is not None

    def _lector(self, proc):
        for linea in proc.stdout:
            p = [x.strip() for x in linea.split(",")]
            if len(p) >= 4:
                d = {"temp": _num(p[0]), "uso": _num(p[1]), "pot": _num(p[2]), "lim": _num(p[3])}
                if d["temp"] is not None:
                    self.ult = (time.time(), d)
            if time.time() - self.consulta > 20:  # nadie pregunta: se cierra (se vuelve a abrir si hace falta)
                break
        try:
            proc.kill()
        except Exception:
            pass

    def leer(self):
        """{'temp', 'uso', 'pot', 'lim'} (valores que no informa la placa: None), o None si no hay datos."""
        self.consulta = time.time()
        if self.nv is not None:
            nv = self.nv
            try:
                d = {"temp": _num(nv.nvmlDeviceGetTemperature(self.h, nv.NVML_TEMPERATURE_GPU)),
                     "uso": _num(nv.nvmlDeviceGetUtilizationRates(self.h).gpu), "pot": None, "lim": self.lim}
            except Exception:
                return None
            try:
                d["pot"] = nv.nvmlDeviceGetPowerUsage(self.h) / 1000.0
            except Exception:
                pass
            return d
        if not self.smi:
            return None
        with self.lock:
            if self.proc is None or self.proc.poll() is not None:
                try:
                    self.proc = subprocess.Popen(
                        [self.smi, "--query-gpu=temperature.gpu,utilization.gpu,power.draw,power.limit",
                         "--format=csv,noheader,nounits", "-lms", "1000"], stdout=subprocess.PIPE,
                        stderr=subprocess.DEVNULL, text=True, creationflags=_NO_WINDOW)
                    threading.Thread(target=self._lector, args=(self.proc,), daemon=True).start()
                except Exception:
                    self.smi = None
                    return None
        if self.ult and time.time() - self.ult[0] < 5:
            return self.ult[1]
        return None


class _Cpu:
    """Uso total del procesador (%) entre una consulta y la siguiente (Windows y Linux)."""

    def __init__(self):
        self.prev = self._tiempos()

    @staticmethod
    def _tiempos():
        try:
            if os.name == "nt":
                import ctypes
                from ctypes import wintypes
                idle, kern, user = wintypes.FILETIME(), wintypes.FILETIME(), wintypes.FILETIME()
                if not ctypes.windll.kernel32.GetSystemTimes(ctypes.byref(idle), ctypes.byref(kern), ctypes.byref(user)):
                    return None
                v = lambda f: (f.dwHighDateTime << 32) | f.dwLowDateTime
                return v(idle), v(kern) + v(user)  # el tiempo de kernel incluye el ocioso
            with open("/proc/stat") as fh:
                c = [int(x) for x in fh.readline().split()[1:]]
            return c[3] + (c[4] if len(c) > 4 else 0), sum(c)
        except Exception:
            return None

    def uso(self):
        t = self._tiempos()
        p, self.prev = self.prev, t
        if not t or not p or t[1] <= p[1]:
            return None
        return max(0.0, min(100.0, 100.0 * (1.0 - (t[0] - p[0]) / (t[1] - p[1]))))


_placa = None
_placa_lock = threading.Lock()


def placa():
    global _placa
    with _placa_lock:
        if _placa is None:
            _placa = _Placa()
        return _placa


class _Control:
    """Decide el ciclo de trabajo (1 = sin frenar) según las mediciones."""

    def __init__(self, gpu=True, cpu=True):
        self.placa = placa() if gpu else None
        if self.placa is not None and not self.placa.hay:
            self.placa = None
        self.cpu = _Cpu() if cpu else None
        self.ciclo = 1.0
        self.g = None
        self.c = None
        u = self.placa.umbral if self.placa is not None else None
        self.t_obj = min(TEMP_GPU, int(u) - 8) if u and u > 60 else TEMP_GPU

    def actualizar(self):
        self.g = self.placa.leer() if self.placa is not None else None
        self.c = self.cpu.uso() if self.cpu is not None else None
        g, c = self.g or {}, self.c
        temp, uso, pot, lim = g.get("temp"), g.get("uso"), g.get("pot"), g.get("lim")
        pot_f = (pot / lim) if (pot and lim) else None
        if temp is not None and temp >= self.t_obj + 4:
            self.ciclo *= 0.8                                    # se pasó de temperatura: frena fuerte
        elif ((temp is not None and temp >= self.t_obj) or (uso is not None and uso >= USO_GPU)
              or (pot_f is not None and pot_f >= POT_GPU) or (c is not None and c >= USO_CPU)):
            self.ciclo *= 0.92                                   # en el límite: frena un poco
        elif ((temp is None or temp <= self.t_obj - 4) and (uso is None or uso < USO_GPU - 5)
              and (pot_f is None or pot_f < POT_GPU - 0.07) and (c is None or c < USO_CPU - 7)):
            self.ciclo = min(1.0, self.ciclo * 1.05 + 0.01)      # con margen: vuelve a acelerar de a poco
        self.ciclo = max(CICLO_MIN, min(1.0, self.ciclo))

    def texto(self):
        partes = []
        if self.g and self.g.get("temp") is not None:
            partes.append("GPU %d °C" % self.g["temp"] + (" · %d %%" % self.g["uso"] if self.g.get("uso") is not None else ""))
        if self.c is not None:
            partes.append("CPU %d %%" % self.c)
        if self.ciclo < 0.99:
            partes.append("regulando al %d %%" % round(100 * self.ciclo))
        return " · ".join(partes)


class Regulador:
    """Para un bucle de trabajo: llamar reg.paso() una vez por vuelta (cuadro, bloque, tramo). Mide cada segundo y,
    si hace falta, duerme lo justo para bajar el ciclo de trabajo."""

    def __init__(self, gpu=True, cpu=True, activo=True):
        self.c = _Control(gpu, cpu) if activo and not apagado() else None
        self.t_fin = time.perf_counter()
        self.t_med = 0.0
        self.t_desp = 0.0
        self.pausado = 0.0
        self.deuda = 0.0

    def paso(self):
        if self.c is None:
            return 0.0
        ahora = time.perf_counter()
        trabajo = max(0.0, ahora - self.t_fin)
        if ahora - self.t_med >= 1.0:
            self.c.actualizar()
            self.t_med = ahora
        if ahora - self.t_desp >= DESPIERTA_CADA:
            mantener_despierta()
            self.t_desp = ahora
        espera = 0.0
        if self.c.ciclo < 0.999:
            # se junta la pausa de varias vueltas cortas y se duerme de a >= 10 ms (más preciso en bucles rápidos)
            self.deuda = min(1.0, self.deuda + trabajo * (1.0 / self.c.ciclo - 1.0))
            if self.deuda >= 0.01:
                espera = self.deuda
                time.sleep(espera)
                self.pausado += espera
                self.deuda = 0.0
        else:
            self.deuda = 0.0
        self.t_fin = time.perf_counter()
        return espera

    @property
    def ciclo(self):
        return self.c.ciclo if self.c is not None else 1.0

    def texto(self):
        return self.c.texto() if self.c is not None else ""


class Supervisor(threading.Thread):
    """Para trabajos que corren en otro proceso: cada segundo mide y, si hace falta frenar, pausa ese proceso (y sus
    hijos) una fracción del segundo. No toca nada si el usuario lo pausó a mano.
      pid_activo(): pid del trabajo en curso o None
      pausa_usuario(): True si el usuario lo tiene en pausa
      suspender(pid, pausar): pausa / reanuda el proceso y sus hijos
      candado: el mismo Lock que usa el botón Pausar/Continuar"""

    PERIODO = 1.0

    def __init__(self, pid_activo, pausa_usuario, suspender, candado=None, gpu=True, cpu=True):
        super().__init__(daemon=True, name="regulador")
        self.pid_activo, self.pausa_usuario, self.suspender = pid_activo, pausa_usuario, suspender
        self.candado = candado or threading.Lock()
        self.c = _Control(gpu, cpu) if not apagado() else None
        self.t_desp = 0.0
        self.frenado = 0.0

    def texto(self):
        return self.c.texto() if (self.c is not None and self.pid_activo()) else ""

    def run(self):
        if self.c is None:
            return
        while True:
            try:
                pid = self.pid_activo()
                if not pid:
                    self.c.ciclo = 1.0
                    time.sleep(self.PERIODO)
                    continue
                if time.time() - self.t_desp >= DESPIERTA_CADA:
                    mantener_despierta()
                    self.t_desp = time.time()
                self.c.actualizar()
                frenar = (1.0 - self.c.ciclo) * self.PERIODO if self.c.ciclo < 0.999 else 0.0
                suspendido = False
                if frenar > 0.02:
                    with self.candado:
                        if not self.pausa_usuario():
                            self.suspender(pid, True)
                            suspendido = True
                if suspendido:
                    try:
                        time.sleep(frenar)
                        self.frenado += frenar
                    finally:
                        with self.candado:
                            if not self.pausa_usuario():  # si el usuario pausó mientras tanto, queda en su pausa
                                self.suspender(pid, False)
                else:
                    frenar = 0.0
                time.sleep(max(0.05, self.PERIODO - frenar))
            except Exception:
                time.sleep(self.PERIODO)
