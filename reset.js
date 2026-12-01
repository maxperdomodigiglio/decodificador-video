// Decodificador de video — reset: borra SOLO el entorno virtual (env).
// No toca tus videos (salidas), archivos recibidos (recibidos) ni recepciones a medias (sesiones).
module.exports = {
  run: [
    {
      method: "fs.rm",
      params: { path: "env" }
    }
  ]
}
