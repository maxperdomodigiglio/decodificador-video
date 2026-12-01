// Decodificador de video — arranque
// Lanza la interfaz Gradio y captura su URL para el botón "Abrir Decodificador" del menú.
module.exports = {
  daemon: true,
  run: [
    {
      method: "shell.run",
      params: {
        venv: "env",
        env: {
          PYTHONUNBUFFERED: "1",
          GRADIO_ANALYTICS_ENABLED: "False"
        },
        message: [
          "python app.py"
        ],
        on: [{
          // Gradio imprime "Running on local URL:  http://127.0.0.1:7860"
          event: "/(http:\\/\\/[0-9.:]+)/",
          done: true
        }]
      }
    },
    {
      // Guarda la URL: pinokio.js la usa para mostrar "Abrir Decodificador"
      method: "local.set",
      params: {
        url: "{{input.event[1]}}"
      }
    }
  ]
}
