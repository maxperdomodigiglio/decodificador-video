// Decodificador de video — instalación
// Crea un entorno virtual Python 3.11 aislado en la carpeta "env" e instala las dependencias.
// FFmpeg viene incluido en el paquete imageio-ffmpeg (no hace falta instalarlo aparte).
module.exports = {
  run: [
    {
      method: "shell.run",
      params: {
        venv: "env",
        venv_python: "3.11",
        message: [
          "uv pip install -r requirements.txt"
        ]
      }
    },
    {
      method: "notify",
      params: { html: "Decodificador de video instalado. Tocá <b>Iniciar</b>." }
    }
  ]
}
