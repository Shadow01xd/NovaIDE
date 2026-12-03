// Catch full-document insertions into a fragment before an agent can duplicate
// an HTML page. Existing malformed documents may still be repaired in place.
function validateHtmlEdit(file, before, after) {
  if (!/\.html?$/i.test(file)) return
  const markup = text => String(text || '').replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
  const prior = markup(before), next = markup(after)
  for (const tag of ['html', 'head', 'body']) {
    const pattern = new RegExp('<' + tag + '(?:\\s[^>]*|\\s*)>', 'gi')
    const count = value => [...value.matchAll(pattern)].length
    if (count(next) > Math.max(1, count(prior))) {
      throw Object.assign(new Error('La edición insertaría otro documento HTML dentro del archivo existente (' + tag + ' duplicado). No se modificó el archivo. Para reemplazar el documento completo usa write_file con el contenido completo; para cambios puntuales usa search_replace solo con el fragmento correspondiente.'), { code: 'INVALID_HTML_STRUCTURE' })
    }
  }
}

module.exports = { validateHtmlEdit }
