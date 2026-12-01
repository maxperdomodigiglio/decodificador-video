// Decodificador de video — menú de Pinokio
// Muestra "Instalar" la primera vez, después "Iniciar", y con la app corriendo "Abrir Decodificador".
module.exports = {
  version: "3.7",
  title: "Decodificador de video",
  description: "Transferí archivos grandes como video de códigos QR (apto YouTube) y reconstruilos verificados con SHA-256",
  icon: "icon.png",
  menu: async (kernel, info) => {
    let installed = info.exists("env")
    let running = {
      install: info.running("install.js"),
      start: info.running("start.js"),
      update: info.running("update.js"),
      reset: info.running("reset.js")
    }
    if (running.install) {
      return [{ default: true, icon: "fa-solid fa-plug", text: "Instalando…", href: "install.js" }]
    } else if (installed) {
      if (running.start) {
        let local = info.local("start.js")
        if (local && local.url) {
          return [
            { default: true, icon: "fa-solid fa-rocket", text: "Abrir Decodificador", href: local.url },
            { icon: "fa-solid fa-terminal", text: "Terminal", href: "start.js" },
            { icon: "fa-solid fa-film", text: "Videos generados", href: "salidas", fs: "view" },
            { icon: "fa-solid fa-box-open", text: "Archivos recibidos", href: "recibidos", fs: "view" }
          ]
        } else {
          return [{ default: true, icon: "fa-solid fa-terminal", text: "Iniciando…", href: "start.js" }]
        }
      } else if (running.update) {
        return [{ default: true, icon: "fa-solid fa-terminal", text: "Actualizando…", href: "update.js" }]
      } else if (running.reset) {
        return [{ default: true, icon: "fa-solid fa-terminal", text: "Reseteando…", href: "reset.js" }]
      } else {
        return [
          { default: true, icon: "fa-solid fa-power-off", text: "Iniciar", href: "start.js" },
          { icon: "fa-solid fa-film", text: "Videos generados", href: "salidas", fs: "view" },
          { icon: "fa-solid fa-box-open", text: "Archivos recibidos", href: "recibidos", fs: "view" },
          { icon: "fa-solid fa-rotate", text: "Actualizar (desde GitHub)", href: "update.js" },
          { icon: "fa-regular fa-circle-xmark", text: "Reset (borra el entorno, no tus archivos)", href: "reset.js" }
        ]
      }
    } else {
      return [{ default: true, icon: "fa-solid fa-plug", text: "Instalar", href: "install.js" }]
    }
  }
}
