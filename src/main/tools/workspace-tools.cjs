const fs = require('fs')
const path = require('path')
const { TextDecoder } = require('util')
const defaultGuard = require('../security/workspace-guard')
const { applyUnifiedDiff } = require('./apply-diff')
const { validateHtmlEdit } = require('./html-edit-guard.cjs')

function createWorkspaceTools({ guard = defaultGuard } = {}) {
  function result(operation) {
    try { return operation() }
    catch (error) { return { success: false, error: error.message, code: error.code || 'WORKSPACE_ERROR' } }
  }
  function error(message, code) { return Object.assign(new Error(message), { code }) }
  function resolve(input, write = false, defaultRoot = false) {
    return guard.resolvePath(defaultRoot && (input === undefined || input === null || input === '') ? '.' : input, { write })
  }
  function logicalPath(input) {
    return path.resolve(guard.getWorkspaceRoot(), input.replace(/[/\\]/g, path.sep))
  }
  function requireFile(file) {
    if (!fs.statSync(file).isFile()) throw error(`La ruta no es un archivo: ${file}`, 'NOT_A_FILE')
  }
  function requireDirectory(dir) {
    if (!fs.statSync(dir).isDirectory()) throw error(`La ruta no es un directorio: ${dir}`, 'NOT_A_DIRECTORY')
  }
  function textContent(file) {
    requireFile(file)
    const bytes = fs.readFileSync(file)
    if (bytes.includes(0)) throw error(`El archivo es binario y no se puede editar como texto: ${file}`, 'BINARY_FILE')
    try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
    catch { throw error(`El archivo no contiene texto UTF-8 válido: ${file}`, 'BINARY_FILE') }
  }
  function contentString(content) {
    if (typeof content !== 'string') throw error('El contenido del archivo debe ser texto.', 'INVALID_CONTENT')
  }
  function entryInfo(full, entry) {
    const info = { name: entry.name, path: full, isDirectory: entry.isDirectory(), isSymbolicLink: entry.isSymbolicLink() }
    try {
      const canonical = resolve(full)
      const stat = fs.statSync(canonical)
      return { ...info, isDirectory: stat.isDirectory(), size: stat.size, canonicalPath: canonical }
    } catch (failure) { return { ...info, blocked: true, error: failure.message } }
  }
  function sortedEntries(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).map(entry => entryInfo(path.join(dir, entry.name), entry))
      .sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name))
  }
  function readFile(input, { startLine, endLine } = {}) {
    return result(() => {
      const file = resolve(input), content = textContent(file), lines = content.split('\n')
      const response = { success: true, path: file, content, totalLines: lines.length }
      if (startLine !== undefined || endLine !== undefined) {
        if ((startLine !== undefined && (!Number.isInteger(startLine) || startLine < 1))
          || (endLine !== undefined && (!Number.isInteger(endLine) || endLine < (startLine || 1)))) {
          throw error('El intervalo de líneas no es válido.', 'INVALID_RANGE')
        }
        const start = startLine || 1, end = Math.min(endLine || lines.length, lines.length)
        response.content = lines.slice(start - 1, end).join('\n')
        response.range = { startLine: start, endLine: end }
      }
      return response
    })
  }
  function writeFile(input, content) {
    return result(() => {
      const file = resolve(input, true)
      contentString(content)
      const previous = fs.existsSync(file) ? textContent(file) : ''
      validateHtmlEdit(file, previous, content)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      // Recheck after creating parents, before following any filesystem links.
      const checked = resolve(file, true)
      fs.writeFileSync(checked, content, 'utf8')
      return { success: true, path: checked }
    })
  }
  function createFile(input, content = '') {
    return result(() => {
      const file = resolve(input, true)
      contentString(content)
      validateHtmlEdit(file, '', content)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const checked = resolve(file, true)
      fs.writeFileSync(checked, content, { encoding: 'utf8', flag: 'wx' })
      return { success: true, path: checked }
    })
  }
  function listFiles(input) {
    return result(() => {
      const dir = resolve(input, false, true)
      requireDirectory(dir)
      return { success: true, path: dir, files: sortedEntries(dir) }
    })
  }
  function createDir(input) {
    return result(() => {
      const dir = resolve(input, true)
      fs.mkdirSync(dir, { recursive: true })
      return { success: true, path: resolve(dir, true) }
    })
  }
  function refuseRoot(file) {
    if (guard.isWorkspaceRoot(file)) throw error('El agente no puede borrar ni mover la carpeta raíz del proyecto.', 'WORKSPACE_ROOT')
  }
  function checkDestructiveTree(full) {
    resolve(full, true)
    const stat = fs.lstatSync(full)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return
    for (const entry of fs.readdirSync(full, { withFileTypes: true })) checkDestructiveTree(path.join(full, entry.name))
  }
  function deleteEntry(input, requireDir = false) {
    return result(() => {
      const canonical = resolve(input, true)
      refuseRoot(canonical)
      const file = logicalPath(input), stat = fs.lstatSync(file)
      if (requireDir && !fs.statSync(file).isDirectory()) throw error('La ruta no es un directorio. Usa delete_file.', 'NOT_A_DIRECTORY')
      checkDestructiveTree(file)
      if (stat.isDirectory() && !stat.isSymbolicLink()) fs.rmSync(file, { recursive: true })
      else fs.unlinkSync(file)
      return { success: true, path: file }
    })
  }
  function moveFile(source, destination, { validateOnly = false } = {}) {
    return result(() => {
      const src = resolve(source, true), dest = resolve(destination, true)
      refuseRoot(src)
      refuseRoot(dest)
      const sourcePath = logicalPath(source), destinationPath = logicalPath(destination)
      checkDestructiveTree(sourcePath)
      if (fs.existsSync(destinationPath)) throw error(`El destino ya existe: ${destinationPath}`, 'EEXIST')
      const relative = path.relative(src, dest)
      if (relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
        && fs.statSync(sourcePath).isDirectory()) throw error('No se puede mover una carpeta dentro de sí misma.', 'INVALID_DESTINATION')
      if (validateOnly) return { success: true, path: destinationPath, source: sourcePath }
      fs.mkdirSync(path.dirname(destinationPath), { recursive: true })
      resolve(destinationPath, true)
      fs.renameSync(sourcePath, destinationPath)
      return { success: true, path: destinationPath, source: sourcePath }
    })
  }
  function getProjectStructure(input, maxDepth = 4, options = {}) {
    return result(() => {
      const root = resolve(input, false, true)
      requireDirectory(root)
      if (maxDepth && typeof maxDepth === 'object') { options = maxDepth; maxDepth = options.maxDepth ?? 4 }
      options ||= {}
      const depthLimit = Number.isInteger(maxDepth) && maxDepth >= 0 ? maxDepth : 4
      const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : 1000
      const contextOnly = new Set(['.git', 'node_modules', '.venv', 'venv'])
      const relativeRoot = path.relative(guard.getWorkspaceRoot(), root)
      const explicitlyInsideDependency = relativeRoot.split(path.sep).some(part => contextOnly.has(part.toLowerCase()))
        || contextOnly.has(path.basename(root).toLowerCase())
      const expandDependencies = options.expandDependencies === true || explicitlyInsideDependency
      const visited = new Set(), omittedDirectories = []
      let entriesListed = 0, truncated = false
      function omitted(node, reason) {
        node.expanded = false
        node.truncated = true
        node.omissionReason = reason
        omittedDirectories.push({ path: node.path, reason })
        truncated = true
      }
      function walk(dir, depth) {
        const canonical = resolve(dir)
        if (visited.has(canonical)) return []
        visited.add(canonical)
        const directory = fs.opendirSync(dir), pending = [], nodes = []
        try {
          // Do not stat an entire dependency folder before applying the budget.
          // One extra directory entry is enough to report omitted content.
          while (pending.length <= maxEntries - entriesListed) {
            const entry = directory.readSync()
            if (!entry) break
            pending.push(entry)
          }
        } finally { directory.closeSync() }
        pending.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
        for (const entry of pending) {
          if (entriesListed >= maxEntries) { truncated = true; break }
          const node = entryInfo(path.join(dir, entry.name), entry)
          entriesListed++
          if (node.isDirectory) {
            node.children = []
            if (node.blocked) omitted(node, 'blocked-path')
            else if (!expandDependencies && contextOnly.has(node.name.toLowerCase())) omitted(node, 'dependency-summary')
            else if (depth >= depthLimit) omitted(node, 'depth-limit')
            else if (entriesListed >= maxEntries) omitted(node, 'entry-limit')
            else if (visited.has(node.canonicalPath)) omitted(node, 'already-visited')
            else { node.expanded = true; node.children = walk(node.path, depth + 1) }
          }
          nodes.push(node)
        }
        return nodes
      }
      const tree = walk(root, 0)
      return { success: true, path: root, tree, truncated, omittedDirectories, entriesListed, maxEntries, maxDepth: depthLimit }
    })
  }
  function searchInFiles(query, input, options = {}) {
    return result(() => {
      if (typeof query !== 'string' || !query) throw error('El texto de búsqueda está vacío.', 'INVALID_QUERY')
      const root = resolve(input, false, true)
      requireDirectory(root)
      options ||= {}
      const limit = Number.isInteger(options.maxResults) && options.maxResults > 0 ? options.maxResults : 200
      const maxFiles = Number.isInteger(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : 10000
      const maxFileBytes = Number.isInteger(options.maxFileBytes) && options.maxFileBytes > 0 ? options.maxFileBytes : 5 * 1024 * 1024
      const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : Math.max(maxFiles * 2, 1000)
      const results = [], skipped = [], visited = new Set()
      let truncated = false, searchedFiles = 0, scannedEntries = 0
      function walk(dir) {
        const canonical = resolve(dir)
        if (visited.has(canonical)) return
        visited.add(canonical)
        const directory = fs.opendirSync(dir)
        try {
          for (;;) {
            const entry = directory.readSync()
            if (!entry) break
            if (searchedFiles >= maxFiles || results.length >= limit || scannedEntries >= maxEntries) { truncated = true; break }
            const info = entryInfo(path.join(dir, entry.name), entry)
            scannedEntries++
            if (info.blocked) { skipped.push({ path: info.path, error: info.error }); continue }
            if (info.isDirectory) walk(info.path)
            else {
              searchedFiles++
              if (info.size > maxFileBytes) {
                skipped.push({ path: info.path, code: 'FILE_TOO_LARGE', error: `El archivo supera el límite de búsqueda de ${maxFileBytes} bytes.` })
                truncated = true
                continue
              }
              try {
                const content = textContent(resolve(info.path)), matches = []
                content.split('\n').forEach((line, index) => {
                  if (line.includes(query)) matches.push({ line: index + 1, text: line.slice(0, 500) })
                })
                if (matches.length) results.push({ path: info.path, matches })
              } catch (failure) { skipped.push({ path: info.path, error: failure.message, code: failure.code }) }
            }
          }
        } finally { directory.closeSync() }
      }
      walk(root)
      return { success: true, path: root, results, skipped, truncated, searchedFiles, scannedEntries, maxFiles, maxFileBytes, maxResults: limit, maxEntries }
    })
  }
  function readDirRecursive(input) {
    return result(() => {
      const root = resolve(input, false, true)
      requireDirectory(root)
      const entries = [{ path: root, isDirectory: true }], visited = new Set()
      function walk(dir) {
        const canonical = resolve(dir)
        if (visited.has(canonical)) return
        visited.add(canonical)
        for (const info of sortedEntries(dir)) {
          if (info.blocked || info.isSymbolicLink) {
            entries.push({ ...info, content: null, skipped: true, error: info.error || 'El snapshot conserva los enlaces simbólicos sin seguirlos.' })
          } else if (info.isDirectory) {
            entries.push({ path: info.path, isDirectory: true })
            walk(info.path)
          } else {
            try { entries.push({ path: info.path, isDirectory: false, content: textContent(resolve(info.path)) }) }
            catch (failure) { entries.push({ path: info.path, isDirectory: false, content: null, skipped: true, error: failure.message, code: failure.code }) }
          }
        }
      }
      walk(root)
      return { success: true, path: root, entries }
    })
  }
  function applyDiff(input, diffText) {
    return result(() => {
      const file = resolve(input, true)
      textContent(file)
      if (typeof diffText !== 'string' || !diffText.trim()) throw error('El diff está vacío.', 'INVALID_DIFF')
      return { ...applyUnifiedDiff(file, diffText), path: file }
    })
  }
  function searchReplace(input, search, replace) {
    return result(() => {
      const file = resolve(input, true), content = textContent(file)
      if (typeof search !== 'string' || !search) throw error('El texto que se reemplazará está vacío.', 'INVALID_SEARCH')
      contentString(replace)
      const pairs = [['©', '&copy;'], ['®', '&reg;'], ['™', '&trade;'], ['–', '&ndash;'], ['—', '&mdash;'],
        ['"', '&ldquo;'], ['"', '&rdquo;'], ["'", '&lsquo;'], ["'", '&rsquo;'], ['<', '&lt;'], ['>', '&gt;'], ['&', '&amp;']]
      const transform = (value, reverse) => pairs.reduce((text, [plain, entity]) => text.split(reverse ? entity : plain).join(reverse ? plain : entity), value)
      const candidates = [[search, replace], [transform(search, false), transform(replace, false)], [transform(search, true), transform(replace, true)]]
      const match = candidates.find(([find]) => content.includes(find))
      if (!match) throw error(`Texto no encontrado en ${file}: ${JSON.stringify(search.slice(0, 120))}. Lee el archivo y copia el texto exacto.`, 'TEXT_NOT_FOUND')
      const updated = content.split(match[0]).join(match[1])
      validateHtmlEdit(file, content, updated)
      fs.writeFileSync(resolve(file, true), updated, 'utf8')
      return { success: true, path: file, content: updated }
    })
  }
  return {
    readFile, writeFile, createFile, listFiles, createDir,
    deleteFile: input => deleteEntry(input), deleteDirectory: input => deleteEntry(input, true),
    moveFile, getProjectStructure, searchInFiles, readDirRecursive, applyDiff, searchReplace,
  }
}

module.exports = { createWorkspaceTools }
