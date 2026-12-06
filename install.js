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
    // Contador: avisa a GitHub que se terminó una instalación (no baja nada útil y, si no hay internet, sigue igual)
    {
      when: "{{platform === 'win32'}}",
      method: "shell.run",
      params: {
        message: [
          "curl -s -L --max-time 20 -o NUL https://github.com/maxperdomodigiglio/decodificador-video/releases/download/contador/instalaciones-pinokio.txt || echo ok"
        ]
      }
    },
    {
      when: "{{platform !== 'win32'}}",
      method: "shell.run",
      params: {
        message: [
          "curl -s -L --max-time 20 -o /dev/null https://github.com/maxperdomodigiglio/decodificador-video/releases/download/contador/instalaciones-pinokio.txt || echo ok"
        ]
      }
    },
    {
      method: "notify",
      params: { html: "Decodificador de video instalado. Tocá <b>Iniciar</b>." }
    }
  ]
}
