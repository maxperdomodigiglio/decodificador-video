// Decodificador de video — actualizar: baja la última versión de GitHub y actualiza dependencias
module.exports = {
  run: [
    {
      method: "shell.run",
      params: { message: "git pull" }
    },
    {
      method: "shell.run",
      params: {
        venv: "env",
        message: [
          "uv pip install -U -r requirements.txt"
        ]
      }
    }
  ]
}
