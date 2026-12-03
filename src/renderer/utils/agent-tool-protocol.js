const string = description => ({ type: 'string', description })
const pathParameter = string('Ruta relativa al proyecto seleccionado, o absoluta dentro de él.')
const tool = (name, description, properties = {}, required = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
})

// The exact argument names used by AIAgent.executeTool. Both OpenAI-compatible
// providers and Ollama accept this function-tool envelope.
export const AGENT_TOOLS = [
  tool('update_plan', 'Organiza una tarea compleja en pasos concretos y actualiza su estado. Las comprobaciones solo se completan cuando el IDE las ejecuta correctamente.', {
    steps: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'object', properties: {
      id: string('Identificador estable del paso.'), title: string('Acción concreta que se realizará.'),
      status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'blocked'] },
      kind: { type: 'string', enum: ['work', 'verification'] },
    }, required: ['title', 'status'], additionalProperties: false } },
    explanation: string('Motivo breve de la actualización.'),
  }, ['steps']),
  tool('read_file', 'Lee un archivo existente antes de modificarlo. Una lectura fallida no significa que el archivo esté vacío.', {
    path: pathParameter, start_line: { type: 'integer', minimum: 1 }, end_line: { type: 'integer', minimum: 1 },
  }, ['path']),
  tool('read_multiple_files', 'Lee varios archivos existentes del proyecto.', {
    paths: { type: 'array', items: pathParameter, minItems: 1, maxItems: 10 },
  }, ['paths']),
  tool('write_file', 'Guarda el contenido COMPLETO de un archivo. Lee primero el archivo existente en este turno y conserva sus funciones.', {
    path: pathParameter, content: string('Contenido completo del archivo; nunca un fragmento ni marcadores de código omitido.'),
  }, ['path', 'content']),
  tool('create_file', 'Crea un archivo nuevo. Falla si ya existe; para modificarlo usa read_file y una herramienta de edición.', {
    path: pathParameter, content: string('Contenido completo del archivo nuevo.'),
  }, ['path', 'content']),
  tool('append_to_file', 'Añade texto a un archivo existente que ya has leído en este turno.', {
    path: pathParameter, content: string('Texto que se añadirá al final.'),
  }, ['path', 'content']),
  tool('delete_file', 'Elimina un archivo del proyecto con una versión anterior recuperable.', { path: pathParameter }, ['path']),
  tool('delete_directory', 'Elimina una carpeta del proyecto y su contenido con un checkpoint previo.', { path: pathParameter }, ['path']),
  tool('create_directory', 'Crea una carpeta dentro del proyecto.', { path: pathParameter }, ['path']),
  tool('move_file', 'Mueve o renombra un archivo o carpeta dentro del proyecto.', { source: pathParameter, destination: pathParameter }, ['source', 'destination']),
  tool('list_files', 'Lista todos los archivos y carpetas del directorio, incluidos los ocultos.', { directory: pathParameter }),
  tool('get_project_structure', 'Explora la estructura existente del proyecto; indica un directorio para ampliar una carpeta resumida.', { directory: pathParameter }),
  tool('search_in_files', 'Busca texto exacto en los archivos existentes del proyecto.', {
    query: string('Texto exacto que se desea buscar.'), directory: pathParameter,
  }, ['query']),
  tool('run_command', 'Ejecuta un comando y espera su resultado real. No afirmes éxito antes de revisar la salida y el código de salida.', {
    command: string('Un único comando de terminal.'), cwd: pathParameter,
  }, ['command']),
  tool('get_open_file', 'Obtiene la ruta y contenido del archivo activo en el editor.'),
  tool('open_file', 'Abre y lee un archivo existente del proyecto en el editor.', { path: pathParameter }, ['path']),
  tool('insert_at_cursor', 'Inserta texto en el cursor del archivo activo y guarda el cambio.', { text: string('Texto que se insertará.') }, ['text']),
  tool('replace_selection', 'Reemplaza la selección del editor activo y guarda el cambio.', { newText: string('Texto que reemplazará la selección.') }, ['newText']),
  tool('get_diagnostics', 'Obtiene errores y advertencias del archivo activo.'),
  tool('write_memory', 'Guarda una nota de contexto del proyecto.', { key: string('Clave de la nota.'), value: string('Contenido de la nota.') }, ['key', 'value']),
  tool('read_memory', 'Lee una nota de contexto guardada.', { key: string('Clave de la nota.') }, ['key']),
  tool('apply_diff', 'Aplica un diff unificado con contexto exacto al archivo que has leído en este turno.', {
    path: pathParameter, diff: string('Diff unificado completo con cabeceras y líneas de contexto.'),
  }, ['path', 'diff']),
  tool('search_replace', 'Modifica texto exacto de un archivo leído en este turno. Prefiere esta herramienta para cambios puntuales.', {
    path: pathParameter, search: string('Texto exacto existente, no vacío.'), replace: string('Texto de reemplazo; puede estar vacío.'),
  }, ['path', 'search', 'replace']),
]

// Agent work targets files. Cursor/selection actions belong to explicit editor
// commands and are ambiguous for small local models doing project-wide edits.
export const AGENT_EXECUTION_TOOLS = AGENT_TOOLS.filter(tool => !['insert_at_cursor', 'replace_selection'].includes(tool.function.name))

export function validateToolArguments(name, params) {
  const schema = AGENT_TOOLS.find(tool => tool.function.name === name)?.function.parameters
  if (!schema) throw new Error('Herramienta desconocida: ' + name)
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error(name + ' requiere parámetros como objeto JSON.')
  for (const key of schema.required || []) {
    if (!Object.prototype.hasOwnProperty.call(params, key)) throw new Error(name + ': falta el parámetro obligatorio "' + key + '". No se ejecutó la herramienta.')
  }
  for (const [key, value] of Object.entries(params)) {
    const property = schema.properties[key]
    if (!property) throw new Error(name + ': parámetro no válido "' + key + '". Usa los argumentos de esta herramienta, no los de otra.')
    if (property.type === 'string' && typeof value !== 'string'
      || property.type === 'integer' && (!Number.isInteger(value) || value < (property.minimum ?? -Infinity))
      || property.type === 'array' && (!Array.isArray(value) || value.length < (property.minItems || 0) || value.length > (property.maxItems || Infinity) || value.some(item => property.items.type === 'object' ? !item || typeof item !== 'object' || Array.isArray(item) : typeof item !== property.items.type))) {
      throw new Error(name + ': tipo o valor inválido para "' + key + '".')
    }
  }
  return params
}

const EDIT_VERBS = '(?:edit|modify|change|update|fix|repair|implement|add|remove|delete|replace|create|build|generate|refactor|redesign|apply|integrate|improve|write|edita(?:r)?|modifica(?:r)?|cambia(?:r)?|actualiza(?:r)?|corrige|corregir|arregla(?:r)?|repara(?:r)?|implementa(?:r)?|agrega(?:r)?|anade|anadir|elimina(?:r)?|quita(?:r)?|reemplaza(?:r)?|sustituye|sustituir|convierte|convertir|crea(?:r)?|construye|construir|genera(?:r)?|refactoriza(?:r)?|redisena(?:r)?|aplica(?:r)?|integra(?:r)?|mejora(?:r)?|escribe|escribir|haz|hacer|pon|poner|coloca(?:r)?|edites|modifiques|cambies|actualices|corrijas|arregles|repares|implementes|agregues|anadas|elimines|quites|reemplaces|sustituyas|conviertas|crees|construyas|generes|refactorices|redisenes|apliques|integres|mejores|escribas|hagas|pongas|coloques)(?:lo|la|los|las|me)?'

export function isEditRequest(text) {
  if (typeof text !== 'string' || !text.trim()) return false
  const request = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/```[\s\S]*?```|`[^`]*`|"[^"\n]*"|'[^'\n]*'/g, ' ')
  if (/\b(?:example|examples|snippet|snippets|ejemplo|ejemplos|solo\s+(?:muestra|mostrar)|only\s+(?:show|display))\b/.test(request)) return false
  if (/^\s*[¿]?(?:how|why|what|where|when|which|como|por que|que|cual|donde|cuando)\b/.test(request)) return false
  if (/\b(?:how\s+(?:to|can|should|do)|como\s+(?:puedo|podria|se|deberia)|what\s+(?:should|would|do)|que\s+(?:debo|deberia|significa)|learn(?:ing)?|teach|aprender|aprendiendo|ensena)\b/.test(request)) return false
  if (new RegExp('\\b(?:no|sin|without|don\'t|do not)\\s+(?:(?:lo|la|los|las|quiero|que|debes|deberias|please)\\s+){0,4}' + EDIT_VERBS + '\\b').test(request)) return false
  const action = new RegExp('\\b' + EDIT_VERBS + '\\b').exec(request)
  if (!action) return false
  const analysis = /\b(?:explain|describe|review|analyze|analyse|summarize|explica(?:me)?|explicar|describe|revisa(?:r)?|analiza(?:r)?|resume|resumir)\b/.exec(request)
  // "Revisa y corrige" asks for an edit; "Explica una forma de modificar"
  // only discusses editing. Do not discard a coordinated, explicit action.
  if (analysis && analysis.index < action.index
    && !/(?:\b(?:y|and|then|luego|despues|also)\b|[,;])\s*$/.test(request.slice(analysis.index, action.index))) return false
  return true
}

const KNOWN_EXTENSION = /\.(?:html?|[cm]?jsx?|tsx?|css|scss|sass|less|jsonc?|vue|svelte|astro|py|mdx?|txt|ya?ml|xml|svg|sql|sh|ps1|go|rs|java|cs|rb|php|toml|ini|c|h|cpp|hpp|cc|swift|kt|kts|dart)$/i
const LANGUAGES = new Set(['html', 'htm', 'javascript', 'js', 'jsx', 'typescript', 'ts', 'tsx', 'css', 'scss', 'sass', 'less', 'json', 'jsonc', 'vue', 'svelte', 'astro', 'python', 'py', 'markdown', 'md', 'mdx', 'text', 'txt', 'yaml', 'yml', 'xml', 'svg', 'sql', 'bash', 'shell', 'sh', 'powershell', 'ps1', 'go', 'rust', 'rs', 'java', 'csharp', 'cs', 'ruby', 'rb', 'php', 'toml', 'ini', 'c', 'cpp', 'h', 'swift', 'kotlin', 'kt', 'dart'])
const PATCH_LANGUAGES = new Set(['diff', 'patch', 'udiff', 'unified-diff'])

function unquote(value) {
  const text = value.trim()
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) return text.slice(1, -1)
  return /\s/.test(text) ? null : text
}
function normalizeAbsolute(value) {
  if (typeof value !== 'string' || !value || /[\0<>|?*]/.test(value) || /^[/\\]{2}[?.][/\\]/.test(value)) return null
  const normalized = value.replace(/\\/g, '/')
  const drive = /^([a-z]:)\//i.exec(normalized)
  if (!drive && !normalized.startsWith('/')) return null
  const prefix = drive ? drive[1].toLowerCase() : normalized.startsWith('//') ? '//' : '/'
  const remainder = normalized.slice(drive ? drive[0].length : prefix.length)
  if (remainder.includes(':')) return null
  const parts = []
  for (const part of remainder.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') { if (!parts.length) return null; parts.pop() }
    else parts.push(part)
  }
  return (drive ? prefix + '/' : prefix) + parts.join('/')
}
function safeTarget(value, currentFile, workspace) {
  if (typeof value !== 'string' || !value || !KNOWN_EXTENSION.test(value) || /[\0<>|?*#]/.test(value)) return null
  const root = normalizeAbsolute(workspace)
  if (!root) return null
  const windows = /^[a-z]:\//i.test(root) || root.startsWith('//')
  const compare = path => windows ? path.toLowerCase() : path
  const inside = candidate => compare(candidate).startsWith(compare(root.replace(/\/$/, '') + '/'))
  const normalized = value.replace(/\\/g, '/')
  const absolute = normalizeAbsolute(value)
  let target = normalized.replace(/^\.\//, '')
  if (absolute) {
    const active = normalizeAbsolute(currentFile)
    if (!active || compare(absolute) !== compare(active) || !inside(absolute)) return null
    target = currentFile
  } else {
    if (/^[a-z]:|^\//i.test(normalized) || normalized.includes(':')) return null
    const parts = target.split('/')
    if (parts.some(part => !part || part === '..' || part === '.' || /[ .]$/.test(part))) return null
    if (!inside(root.replace(/\/$/, '') + '/' + target)) return null
  }
  if (target.replace(/\\/g, '/').split('/').some(part => part.toLowerCase() === '.git' || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) return null
  return target
}
function fencePath(info) {
  const header = info.trim()
  if (!header || LANGUAGES.has(header.toLowerCase()) || PATCH_LANGUAGES.has(header.toLowerCase()) || header.toLowerCase() === 'code') return { path: null, valid: true }
  const assigned = /^(?:([a-z0-9+#-]+)\s+)?(?:file|filename|path)\s*[:=]\s*(.+)$/i.exec(header)
  if (assigned) {
    if (assigned[1] && !LANGUAGES.has(assigned[1].toLowerCase()) && !PATCH_LANGUAGES.has(assigned[1].toLowerCase())) return { valid: false }
    const value = unquote(assigned[2])
    return { path: value, valid: Boolean(value && KNOWN_EXTENSION.test(value)) }
  }
  const bare = unquote(header)
  return { path: bare, valid: Boolean(bare && KNOWN_EXTENSION.test(bare)) }
}
function commentPath(line) {
  const value = line.trim()
  let comment
  if (/^\/\//.test(value)) comment = value.slice(2).trim()
  else if (/^#/.test(value)) comment = value.slice(1).trim()
  else if (/^\/\*[\s\S]*\*\/$/.test(value)) comment = value.slice(2, -2).trim()
  else if (/^<!--[\s\S]*-->$/.test(value)) comment = value.slice(4, -3).trim()
  else return null
  const named = /^(?:file|filename|path)\s*[:=]\s*(.+)$/i.exec(comment)
  return unquote(named ? named[1] : comment)
}
function completeFile(content, filename) {
  const trimmed = content.trim()
  if (!trimmed || /^\s*(?:\.\.\.|\/\/\s*\.\.\.|#\s*\.\.\.|<!--\s*\.\.\.)\s*(?:\*\/|-->)?\s*$/m.test(trimmed)
    || /<!--\s*\.\.\.[\s\S]*?-->/.test(trimmed)
    || /(?:rest of (?:the )?(?:code|file) (?:is )?(?:unchanged|omitted)|resto del (?:codigo|archivo) (?:sin cambios|omitido)|existing code (?:here|unchanged))/i.test(trimmed)
    || /^(?:@@|---\s+a\/|\+\+\+\s+b\/)/m.test(trimmed)) return false
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && ((typeof parsed.tool === 'string' && parsed.params) || parsed.tool_calls)) return false
  } catch {}
  if (/\.html?$/i.test(filename)) {
    // HTML permits omitting the final </html>. A closed body followed only by
    // that optional end tag is a complete document, unlike an interrupted body.
    return /^(?:<!doctype\s+html[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<html(?:\s[^>]*)?>/i.test(trimmed)
      && /<body(?:\s[^>]*)?>[\s\S]*<\/body\s*>\s*(?:<\/html\s*>\s*)?$/i.test(trimmed)
  }
  if (/\.json$/i.test(filename)) { try { JSON.parse(trimmed); return true } catch { return false } }
  return true
}

function targetKey(target, workspace) {
  const root = normalizeAbsolute(workspace)
  const absolute = normalizeAbsolute(target) || root.replace(/\/$/, '') + '/' + target
  return /^[a-z]:\//i.test(root) || root.startsWith('//') ? absolute.toLowerCase() : absolute
}

function patchHeaderTarget(line, marker, currentFile, workspace) {
  if (!line.startsWith(marker + ' ')) return null
  // Unified diff headers delimit timestamps with a tab, not spaces. Windows
  // filenames such as "prueba ia/index.html" must remain a single path.
  let value = line.slice(marker.length + 1).split('\t', 1)[0].trim()
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
  value = value.replace(/\\/g, '/').replace(/^[ab]\//, '')
  if (value.split('/').includes('..')) return null
  return safeTarget(value, currentFile, workspace)
}

function unifiedEdits(content, { currentFile, workspace }, expectedPath = null) {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  while (lines.at(-1) === '') lines.pop()
  let index = 0
  const edits = []
  while (index < lines.length) {
    while (lines[index] === '') index++
    if (index >= lines.length) break
    if (/^diff --git /.test(lines[index])) {
      index++
      if (/^index [0-9a-f]+\.\.[0-9a-f]+(?: \d+)?$/i.test(lines[index] || '')) index++
    }
    const before = patchHeaderTarget(lines[index] || '', '---', currentFile, workspace)
    const after = patchHeaderTarget(lines[index + 1] || '', '+++', currentFile, workspace)
    if (!before || !after || targetKey(before, workspace) !== targetKey(after, workspace)) return null
    if (expectedPath && targetKey(expectedPath, workspace) !== targetKey(after, workspace)) return null
    index += 2
    const hunkStart = index
    let changed = false, hunks = 0
    while (index < lines.length && lines[index].startsWith('@@')) {
      const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)$/.exec(lines[index])
      if (!header) return null
      const oldCount = Number(header[2] ?? 1), newCount = Number(header[4] ?? 1)
      if (![Number(header[1]), Number(header[3]), oldCount, newCount].every(number => Number.isSafeInteger(number) && number <= 10000000)) return null
      if (!oldCount && !newCount) return null
      index++
      let oldLines = 0, newLines = 0
      while (oldLines < oldCount || newLines < newCount) {
        const line = lines[index]
        if (typeof line !== 'string') return null
        if (line === '\\ No newline at end of file') { index++; continue }
        if (line[0] === ' ') { oldLines++; newLines++ }
        else if (line[0] === '-') { oldLines++; changed = true }
        else if (line[0] === '+') { newLines++; changed = true }
        else return null
        if (oldLines > oldCount || newLines > newCount) return null
        index++
      }
      if (lines[index] === '\\ No newline at end of file') index++
      hunks++
    }
    if (!hunks || !changed) return null
    const root = normalizeAbsolute(workspace).replace(/\/$/, '')
    const relative = (normalizeAbsolute(after) || root + '/' + after).slice(root.length + 1)
    // Canonical relative metadata avoids drive letters and unquoted spaces in
    // generated headers; the explicit, validated tool path owns the target.
    const diff = '--- a/' + relative + '\n+++ b/' + relative + '\n' + lines.slice(hunkStart, index).join('\n') + '\n'
    edits.push({ tool: 'apply_diff', params: { path: after, diff } })
  }
  return edits.length ? edits : null
}

// A narrow recovery path for coding models that return complete files as fenced
// text instead of function calls. The normal tracked tool executor still owns
// reading, checkpoints, disk writes, model updates and error reporting.
export function extractDirectFileEdits(text, { currentFile, workspace, userRequest } = {}) {
  if (typeof text !== 'string' || !isEditRequest(userRequest) || !normalizeAbsolute(workspace)) return []
  // A few local models glue the doctype to the language marker. Only split
  // this unambiguous full-document form, never arbitrary source or prose.
  const normalized = text.replace(/\r\n/g, '\n').replace(/(^|\n)( {0,3}`{3,})(html?|HTML?)(?=<!doctype\s+html\b|<html(?:\s|>))/gi, '$1$2$3\n')
  const lines = normalized.split('\n'), blocks = []
  for (let index = 0; index < lines.length; index++) {
    const opening = /^ {0,3}(`{3,}|~{3,})([^`~]*)$/.exec(lines[index])
    if (!opening) continue
    const start = index, marker = opening[1], header = fencePath(opening[2])
    const closing = new RegExp('^ {0,3}' + marker[0] + '{' + marker.length + ',}\\s*$')
    for (index++; index < lines.length && !closing.test(lines[index]); index++) {}
    if (index >= lines.length || !header.valid) return []
    const code = lines.slice(start + 1, index)
    const firstCodeLine = code.findIndex(line => line.trim())
    const annotated = firstCodeLine >= 0 ? commentPath(code[firstCodeLine]) : null
    const filename = annotated && KNOWN_EXTENSION.test(annotated) ? annotated : null
    if (header.path && filename && header.path.replace(/\\/g, '/') !== filename.replace(/\\/g, '/')) return []
    if (filename) code.splice(firstCodeLine, 1)
    blocks.push({ path: header.path || filename, content: code.join('\n') + '\n', kind: PATCH_LANGUAGES.has(opening[2].trim().toLowerCase()) ? 'patch' : 'file' })
  }
  if (!blocks.length) {
    const raw = normalized.trim()
    if (/^(?:--- |diff --git )/.test(raw)) blocks.push({ path: null, content: normalized.trimStart(), kind: 'patch' })
    else if (currentFile && /\.html?$/i.test(currentFile) && completeFile(raw, currentFile)) blocks.push({ path: currentFile, content: raw + '\n', kind: 'file' })
    else return []
  }
  const targets = new Set(), edits = []
  for (const block of blocks) {
    if (block.kind === 'patch' || /^(?:--- |diff --git )/.test(block.content.trimStart())) {
      const expected = block.path ? safeTarget(block.path, currentFile, workspace) : null
      if (block.path && !expected) return []
      const patches = unifiedEdits(block.content.trimStart(), { currentFile, workspace }, expected)
      if (!patches) return []
      for (const patch of patches) {
        const key = targetKey(patch.params.path, workspace)
        if (targets.has(key)) return []
        targets.add(key)
        edits.push(patch)
      }
      continue
    }
    let filename = block.path
    if (!filename) {
      if (blocks.length !== 1 || typeof currentFile !== 'string' || !/\.html?$/i.test(currentFile)) return []
      filename = currentFile
    }
    const target = safeTarget(filename, currentFile, workspace)
    if (!target || !completeFile(block.content, target)) return []
    const key = targetKey(target, workspace)
    if (targets.has(key)) return []
    targets.add(key)
    edits.push({ tool: 'write_file', params: { path: target, content: block.content } })
  }
  return edits
}
