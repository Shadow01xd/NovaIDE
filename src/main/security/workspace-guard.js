/** Canonical project paths shared by the agent's file and command tools. */
const path = require('path')
const fs = require('fs')

function createWorkspaceGuard() {
  let workspaceRoot = null

  function validatePath(value) {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Error('La ruta de proyecto no es válida.')
    // Drive-relative paths, device namespaces and alternate data streams do not
    // identify ordinary files relative to the selected project.
    if (/^[a-z]:[^/\\]/i.test(value) || /^[a-z]:$/i.test(value)
      || /^[/\\]{2}[?.][/\\]/.test(value)) throw new Error('La ruta de proyecto no es válida.')
    const normalized = value.replace(/[/\\]/g, path.sep)
    const withoutDrive = process.platform === 'win32' ? normalized.replace(/^[a-z]:/i, '') : normalized
    if (withoutDrive.includes(':')) throw new Error('La ruta de proyecto no es válida.')
    if (process.platform === 'win32' && withoutDrive.split(path.sep).some(part => part !== '.' && part !== '..' && /[ .]$/.test(part))) {
      throw new Error('La ruta de proyecto no es válida.')
    }
    if (process.platform === 'win32' && withoutDrive.split(path.sep).some(part => /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
      throw new Error('La ruta de proyecto no es válida.')
    }
    return normalized
  }

  function canonicalPath(absolute) {
    let current = absolute
    const missing = []
    for (;;) {
      try { return path.join(fs.realpathSync.native(current), ...missing.reverse()) }
      catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error
        // A dangling link is not a harmless missing file: a write could follow
        // its missing target outside the selected project.
        try {
          if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`Enlace simbólico no disponible: ${current}`)
        } catch (statError) {
          if (!['ENOENT', 'ENOTDIR'].includes(statError.code)) throw statError
        }
        const parent = path.dirname(current)
        if (parent === current) throw error
        missing.push(path.basename(current))
        current = parent
      }
    }
  }
  function inside(candidate) {
    const relative = path.relative(workspaceRoot, candidate)
    return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
  }
  function gitPath(candidate) {
    return path.relative(workspaceRoot, candidate).split(path.sep).some(part => part.toLowerCase() === '.git')
  }
  function setWorkspaceRoot(rootPath) {
    if (rootPath === null || rootPath === undefined || rootPath === '') { workspaceRoot = null; return }
    const normalized = validatePath(rootPath)
    if (!path.isAbsolute(normalized)) throw new Error('La carpeta del proyecto debe ser una ruta absoluta.')
    const resolved = canonicalPath(path.resolve(normalized))
    if (!fs.statSync(resolved).isDirectory()) throw new Error('La carpeta del proyecto no es un directorio.')
    workspaceRoot = resolved
  }
  function getWorkspaceRoot() { return workspaceRoot }
  function resolvePath(input, { write = false } = {}) {
    if (!workspaceRoot) throw new Error('No hay ninguna carpeta de proyecto abierta: el agente solo puede trabajar dentro de un proyecto.')
    const value = validatePath(input)
    const absolute = path.resolve(workspaceRoot, value)
    const resolved = canonicalPath(absolute)
    if (!inside(resolved)) throw new Error(`Ruta fuera del proyecto bloqueada por seguridad: ${input}`)
    if (write && (gitPath(absolute) || gitPath(resolved))) throw new Error(`El agente no puede modificar la carpeta .git: ${input}`)
    return resolved
  }
  function isInsideWorkspace(input) {
    try { resolvePath(input); return true } catch { return false }
  }
  function isWorkspaceRoot(input) {
    try { return path.relative(workspaceRoot, resolvePath(input)) === '' } catch { return false }
  }
  function checkPaths(paths, options = {}) {
    try {
      if (!workspaceRoot) throw new Error('No hay ninguna carpeta de proyecto abierta: el agente solo puede trabajar dentro de un proyecto.')
      if (!Array.isArray(paths) || !paths.length) throw new Error('No se recibió ninguna ruta de proyecto.')
      for (const input of paths) resolvePath(input, options)
      return null
    } catch (error) { return error.message }
  }
  return { setWorkspaceRoot, getWorkspaceRoot, resolvePath, isInsideWorkspace, isWorkspaceRoot, checkPaths }
}

module.exports = { ...createWorkspaceGuard(), createWorkspaceGuard }
