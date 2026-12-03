'use strict'

const nativeFs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const clone = value => JSON.parse(JSON.stringify(value))
const inside = (root, candidate) => {
  const relative = path.relative(root, candidate)
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
}
const contains = (root, candidate) => root === candidate || candidate.startsWith(root ? root + '/' : '')
const depth = value => value.split('/').length

class AgentHistoryStore {
  constructor({ directory, getWorkspaceRoot, fs = nativeFs, maxSnapshotBytes = 128 * 1024 * 1024, maxSnapshotEntries = 100000 } = {}) {
    if (!directory || typeof getWorkspaceRoot !== 'function') throw new Error('Agent history requires a storage directory and selected workspace.')
    this.fs = fs
    this.directory = path.resolve(directory)
    this.getWorkspaceRoot = getWorkspaceRoot
    this.maxSnapshotBytes = maxSnapshotBytes
    this.maxSnapshotEntries = maxSnapshotEntries
  }

  _context(workspace) {
    const selected = this.getWorkspaceRoot()
    if (!selected || typeof workspace !== 'string' || !workspace) throw new Error('Abre una carpeta de proyecto para guardar el historial del agente.')
    const root = this.fs.realpathSync.native ? this.fs.realpathSync.native(selected) : this.fs.realpathSync(selected)
    const requested = this.fs.realpathSync.native ? this.fs.realpathSync.native(workspace) : this.fs.realpathSync(workspace)
    if (path.relative(root, requested) !== '') throw new Error('El historial solo puede operar en el proyecto seleccionado.')
    const directory = path.join(this.directory, hash(process.platform === 'win32' ? root.toLowerCase() : root))
    this.fs.mkdirSync(path.join(directory, 'blobs'), { recursive: true })
    return { root, directory, index: path.join(directory, 'index.json'), journal: path.join(directory, 'restore-journal.json') }
  }

  _read(context) {
    let data
    try { data = JSON.parse(this.fs.readFileSync(context.index, 'utf8')) }
    catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`No se pudo leer el historial guardado: ${error.message}`)
      data = { version: 1, workspace: context.root, conversations: [], checkpoints: [] }
    }
    if (data.version !== 1 || data.workspace !== context.root || !Array.isArray(data.conversations) || !Array.isArray(data.checkpoints)) {
      throw new Error('El historial guardado tiene un formato inválido; se conservó sin sobrescribir.')
    }
    return data
  }

  _atomic(file, bytes, mode = 0o600) {
    const temporary = `${file}.${crypto.randomUUID()}.tmp`
    let descriptor
    try {
      descriptor = this.fs.openSync(temporary, 'wx', mode)
      this.fs.writeFileSync(descriptor, bytes)
      this.fs.chmodSync(temporary, mode)
      this.fs.fsyncSync(descriptor)
      this.fs.closeSync(descriptor)
      descriptor = undefined
      this.fs.renameSync(temporary, file)
    } finally {
      if (descriptor !== undefined) this.fs.closeSync(descriptor)
      try { this.fs.unlinkSync(temporary) } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
  }

  _write(context, data) {
    data.updatedAt = new Date().toISOString()
    this._atomic(context.index, JSON.stringify(data))
  }

  _relative(context, input) {
    const value = typeof input === 'string' ? input : input?.path
    if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error('Ruta de checkpoint inválida.')
    const absolute = path.resolve(context.root, value)
    if (!inside(context.root, absolute)) throw new Error(`Ruta fuera del proyecto: ${value}`)
    if (inside(this.directory, absolute)) throw new Error('El agente no puede modificar su almacén interno de historial.')
    const relative = path.relative(context.root, absolute)
    if (relative.split(path.sep).some(part => part.toLowerCase() === '.git')) throw new Error('Los checkpoints no pueden modificar .git.')
    let current = context.root
    let canonical = context.root
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment)
      try {
        if (this.fs.lstatSync(current).isSymbolicLink()) throw new Error(`No se puede capturar un enlace simbólico: ${current}`)
        canonical = this.fs.realpathSync.native ? this.fs.realpathSync.native(current) : this.fs.realpathSync(current)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        canonical = path.join(canonical, segment)
      }
    }
    if (!inside(context.root, canonical)) throw new Error(`Ruta fuera del proyecto: ${value}`)
    return path.relative(context.root, canonical).split(path.sep).join('/')
  }

  _file(context, relative) {
    return path.join(context.root, ...relative.split('/').filter(Boolean))
  }

  _blob(context, bytes) {
    const id = hash(bytes), file = path.join(context.directory, 'blobs', id)
    if (!this.fs.existsSync(file)) this._atomic(file, bytes)
    return id
  }

  _bytes(context, id) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Referencia binaria de checkpoint inválida.')
    const bytes = this.fs.readFileSync(path.join(context.directory, 'blobs', id))
    if (hash(bytes) !== id) throw new Error('El contenido binario del checkpoint está dañado.')
    return bytes
  }

  _snapshot(context, root, exclude = []) {
    const nodes = []
    let total = 0
    const visit = relative => {
      const file = this._file(context, relative)
      let stat
      try { stat = this.fs.lstatSync(file) }
      catch (error) { if (error.code === 'ENOENT') return; throw error }
      if (stat.isSymbolicLink()) throw new Error(`No se puede capturar un enlace simbólico: ${file}`)
      if (nodes.length >= this.maxSnapshotEntries) throw new Error('El checkpoint supera el límite de archivos; no se realizó la operación.')
      if (stat.isDirectory()) {
        nodes.push({ path: relative, kind: 'directory', mode: stat.mode & 0o777 })
        for (const name of this.fs.readdirSync(file).sort()) {
          // Git's internal database is outside the agent's writable scope.
          if (name.toLowerCase() === '.git') continue
          const child = relative ? `${relative}/${name}` : name
          if (inside(this.directory, this._file(context, child))) continue
          if (exclude.some(item => contains(item, child))) continue
          visit(child)
        }
      } else if (stat.isFile()) {
        total += stat.size
        if (total > this.maxSnapshotBytes) throw new Error('El checkpoint supera el límite de datos; no se realizó la operación.')
        const bytes = this.fs.readFileSync(file)
        nodes.push({ path: relative, kind: 'file', blob: this._blob(context, bytes), mode: stat.mode & 0o777, size: bytes.length })
      } else throw new Error(`Tipo de archivo no compatible con restauración: ${file}`)
    }
    visit(root)
    return { root, nodes }
  }

  _summary(context, checkpoint) {
    return {
      id: checkpoint.id, label: checkpoint.label, timestamp: checkpoint.timestamp,
      meta: clone(checkpoint.meta || {}), status: checkpoint.status,
      entries: checkpoint.roots.map(entry => {
        const original = entry.before.nodes.find(node => node.path === entry.path)
        return { path: this._file(context, entry.path), type: original?.kind === 'directory' ? 'directory' : 'file', existed: Boolean(original), stats: entry.stats, exclude: entry.exclude || [] }
      }),
    }
  }

  _checkpoint(data, id) {
    const checkpoint = data.checkpoints.find(item => item.id === id)
    if (!checkpoint) throw new Error(`Checkpoint no encontrado: ${id}`)
    return checkpoint
  }

  _assertNoJournal(context) {
    if (this.fs.existsSync(context.journal)) throw new Error('Una restauración anterior quedó interrumpida. Conserva el historial y revisa restore-journal.json antes de continuar.')
  }

  load(workspace) {
    const context = this._context(workspace), data = this._read(context)
    return { conversations: clone(data.conversations), checkpoints: data.checkpoints.map(item => this._summary(context, item)), restoreRecoveryRequired: this.fs.existsSync(context.journal) }
  }

  saveConversation(workspace, conversation) {
    const context = this._context(workspace), data = this._read(context)
    if (!conversation || typeof conversation.id !== 'string' || !conversation.id || !Array.isArray(conversation.messages)) throw new Error('Conversación inválida.')
    const saved = clone(conversation)
    saved.updatedAt = new Date().toISOString()
    const index = data.conversations.findIndex(item => item.id === saved.id)
    if (index < 0) data.conversations.push(saved)
    else data.conversations[index] = saved
    this._write(context, data)
    return saved
  }

  deleteConversation(workspace, id) {
    const context = this._context(workspace), data = this._read(context)
    data.conversations = data.conversations.filter(item => item.id !== id)
    this._write(context, data)
    return true
  }

  _addPaths(context, checkpoint, paths) {
    if (!Array.isArray(paths)) throw new Error('Se requiere una lista de rutas para el checkpoint.')
    for (const input of paths) {
      let relative = this._relative(context, input)
      // Include parents created by a new file/move, so restoring also removes
      // the exact empty directory structure the agent introduced.
      let parent = path.posix.dirname(relative)
      while (parent && parent !== '.' && !this.fs.existsSync(this._file(context, parent))) {
        relative = parent
        parent = path.posix.dirname(parent)
      }
      if (checkpoint.roots.some(item => contains(item.path, relative) && !(item.exclude || []).some(excluded => contains(excluded, relative)))) continue
      const exclude = Array.isArray(input?.exclude) ? input.exclude.filter(item => item !== '.git').map(item => this._relative(context, path.join(this._file(context, relative), item))) : []
      const before = this._snapshot(context, relative, exclude)
      const descendants = checkpoint.roots.filter(item => contains(relative, item.path) && !exclude.some(excluded => contains(excluded, item.path)))
      for (const existing of descendants) {
        before.nodes = before.nodes.filter(node => !contains(existing.path, node.path) || (existing.exclude || []).some(excluded => contains(excluded, node.path))).concat(existing.before.nodes)
      }
      before.nodes.sort((a, b) => a.path.localeCompare(b.path))
      checkpoint.roots = checkpoint.roots.filter(item => !descendants.includes(item))
      checkpoint.roots.push({ path: relative, before, after: null, exclude })
    }
  }

  createCheckpoint(workspace, { label = 'Cambios del agente', meta = {}, paths = [] } = {}) {
    const context = this._context(workspace), data = this._read(context)
    this._assertNoJournal(context)
    const checkpoint = { id: `cp_${crypto.randomUUID()}`, label, meta: clone(meta), timestamp: Date.now(), status: 'capturing', roots: [] }
    this._addPaths(context, checkpoint, paths)
    if (!checkpoint.roots.length) return null
    data.checkpoints.push(checkpoint)
    this._write(context, data)
    return this._summary(context, checkpoint)
  }

  addCheckpointPaths(workspace, id, paths) {
    const context = this._context(workspace), data = this._read(context)
    this._assertNoJournal(context)
    const checkpoint = this._checkpoint(data, id)
    if (checkpoint.status === 'restored') throw new Error('El checkpoint ya fue restaurado.')
    this._addPaths(context, checkpoint, paths)
    this._write(context, data)
    return this._summary(context, checkpoint)
  }

  finalizeCheckpoint(workspace, id, paths) {
    const context = this._context(workspace), data = this._read(context)
    this._assertNoJournal(context)
    const checkpoint = this._checkpoint(data, id)
    const selected = paths?.map(item => this._relative(context, item))
    for (const entry of checkpoint.roots) {
      if (!selected || selected.some(item => contains(entry.path, item) || contains(item, entry.path))) entry.after = this._snapshot(context, entry.path, entry.exclude)
    }
    checkpoint.status = checkpoint.roots.every(item => item.after) ? 'ready' : 'capturing'
    this._write(context, data)
    return this._summary(context, checkpoint)
  }

  setCheckpointMeta(workspace, id, meta) {
    const context = this._context(workspace), data = this._read(context), checkpoint = this._checkpoint(data, id)
    checkpoint.meta = { ...checkpoint.meta, ...clone(meta) }
    this._write(context, data)
    return this._summary(context, checkpoint)
  }

  setEntryStats(workspace, id, file, added, removed) {
    const context = this._context(workspace), data = this._read(context), checkpoint = this._checkpoint(data, id)
    const relative = this._relative(context, file)
    const entry = checkpoint.roots.find(item => contains(item.path, relative))
    if (entry) entry.stats = { added, removed }
    this._write(context, data)
    return this._summary(context, checkpoint)
  }

  _node(context, relative) {
    const snapshot = this._snapshot(context, relative)
    return snapshot.nodes.find(node => node.path === relative) || null
  }

  _equal(first, second) {
    return JSON.stringify(first.map(item => ({ ...item })).sort((a, b) => a.path.localeCompare(b.path))) === JSON.stringify(second.map(item => ({ ...item })).sort((a, b) => a.path.localeCompare(b.path)))
  }

  _applyNode(context, relative, node) {
    const file = this._file(context, relative)
    this._relative(context, file)
    if (!node) {
      let stat
      try { stat = this.fs.lstatSync(file) } catch (error) { if (error.code === 'ENOENT') return; throw error }
      if (stat.isDirectory()) this.fs.rmdirSync(file)
      else this.fs.unlinkSync(file)
    } else if (node.kind === 'directory') {
      this.fs.mkdirSync(file)
      this.fs.chmodSync(file, node.mode)
    } else {
      this._atomic(file, this._bytes(context, node.blob), node.mode)
    }
  }

  restoreCheckpoints(workspace, ids) {
    const result = { success: false, restored: [], deleted: [], errors: [], conflicts: [] }
    let context, data, journal
    try {
      context = this._context(workspace)
      this._assertNoJournal(context)
      data = this._read(context)
      if (!Array.isArray(ids) || !ids.length) throw new Error('Selecciona al menos un checkpoint para restaurar.')
      const checkpoints = [...new Set(ids)].map(id => this._checkpoint(data, id)).sort((a, b) => b.timestamp - a.timestamp || data.checkpoints.indexOf(b) - data.checkpoints.indexOf(a))
      if (checkpoints.some(checkpoint => checkpoint.roots.some(entry => !entry.after))) throw new Error('Falta el estado posterior de un cambio; no se restauró ningún archivo.')
      const roots = [...new Set(checkpoints.flatMap(checkpoint => checkpoint.roots.map(entry => entry.path)))].filter((root, _, all) => !all.some(other => other !== root && contains(other, root)))
      const current = new Map()
      const exclusions = [...new Set(checkpoints.flatMap(checkpoint => checkpoint.roots.flatMap(entry => entry.exclude || [])))]
      for (const root of roots) for (const node of this._snapshot(context, this._relative(context, this._file(context, root)), exclusions).nodes) current.set(node.path, node)
      // An explicit file edit may opt into a generated subtree excluded from a
      // broad command checkpoint. Read that precise subtree, never all ignored
      // dependencies, so its bytes still participate in conflict detection.
      for (const checkpoint of checkpoints) for (const entry of checkpoint.roots) {
        if (!exclusions.some(excluded => contains(excluded, entry.path))) continue
        for (const node of this._snapshot(context, entry.path, entry.exclude).nodes) current.set(node.path, node)
      }
      const target = new Map(current)
      for (const checkpoint of checkpoints) for (const entry of checkpoint.roots) {
        const existing = [...target.values()].filter(node => contains(entry.path, node.path) && !(entry.exclude || []).some(excluded => contains(excluded, node.path)))
        if (this._equal(existing, entry.before.nodes)) continue // Already restored; preserve idempotency.
        if (!this._equal(existing, entry.after.nodes)) {
          result.conflicts.push({ path: this._file(context, entry.path), checkpointId: checkpoint.id, reason: 'El archivo cambió después del agente; se conservó tu versión actual.' })
          continue
        }
        for (const key of target.keys()) if (contains(entry.path, key) && !(entry.exclude || []).some(excluded => contains(excluded, key))) target.delete(key)
        for (const node of entry.before.nodes) target.set(node.path, node)
      }
      if (result.conflicts.length) {
        result.errors.push('No se restauró ningún archivo porque hay cambios posteriores en conflicto.')
        return result
      }
      // Verify every required blob before touching project files.
      for (const node of target.values()) if (node.kind === 'file') this._bytes(context, node.blob)
      const operations = []
      const removed = [...current.values()].filter(node => !target.has(node.path) || target.get(node.path).kind !== node.kind).sort((a, b) => depth(b.path) - depth(a.path))
      for (const node of removed) operations.push({ path: node.path, before: node, after: null })
      const directories = [...target.values()].filter(node => node.kind === 'directory' && current.get(node.path)?.kind !== 'directory').sort((a, b) => depth(a.path) - depth(b.path))
      for (const node of directories) operations.push({ path: node.path, before: null, after: node })
      for (const node of target.values()) if (node.kind === 'file' && !this._equal([node], current.has(node.path) ? [current.get(node.path)] : [])) {
        operations.push({ path: node.path, before: current.get(node.path)?.kind === 'file' ? current.get(node.path) : null, after: node })
      }
      journal = { version: 1, workspace: context.root, checkpointIds: checkpoints.map(item => item.id), operations, applied: 0 }
      this._atomic(context.journal, JSON.stringify(journal))
      for (const operation of operations) {
        // Recheck the immediate object; external edits are never silently
        // overwritten even if they arrive after the transaction preflight.
        const actual = this._node(context, operation.path)
        if (!this._equal(actual ? [actual] : [], operation.before ? [operation.before] : [])) throw new Error(`La ruta cambió durante la restauración: ${operation.path}`)
        this._applyNode(context, operation.path, operation.after)
        journal.applied++
        this._atomic(context.journal, JSON.stringify(journal))
      }
      for (const checkpoint of checkpoints) { checkpoint.status = 'restored'; checkpoint.restoredAt = new Date().toISOString() }
      this._write(context, data)
      this.fs.unlinkSync(context.journal)
      journal = null
      result.success = true
      result.restored = operations.filter(item => item.after).map(item => this._file(context, item.path))
      result.deleted = operations.filter(item => !item.after && !target.has(item.path)).map(item => this._file(context, item.path))
    } catch (error) {
      result.errors.push(error.message)
      if (journal && context) {
        let rollbackFailed = false
        for (const operation of journal.operations.slice(0, journal.applied + 1).reverse()) {
          try {
            const actual = this._node(context, operation.path)
            if (this._equal(actual ? [actual] : [], operation.before ? [operation.before] : [])) continue
            if (!this._equal(actual ? [actual] : [], operation.after ? [operation.after] : [])) throw new Error(`Cambio externo en ${operation.path}`)
            this._applyNode(context, operation.path, operation.before)
          } catch (rollbackError) { rollbackFailed = true; result.errors.push(`No se pudo revertir la restauración incompleta: ${rollbackError.message}`) }
        }
        if (!rollbackFailed) {
          try { this.fs.unlinkSync(context.journal) } catch (cleanupError) { if (cleanupError.code !== 'ENOENT') result.errors.push(cleanupError.message) }
        }
      }
    }
    return result
  }

  removeCheckpoints(workspace, ids) {
    const context = this._context(workspace), data = this._read(context)
    this._assertNoJournal(context)
    const selected = new Set(ids)
    data.checkpoints = data.checkpoints.filter(item => !selected.has(item.id))
    this._write(context, data)
    return true
  }

  clearCheckpoints(workspace) {
    const context = this._context(workspace), data = this._read(context)
    return this.removeCheckpoints(workspace, data.checkpoints.map(item => item.id))
  }
}

module.exports = { AgentHistoryStore, createAgentHistoryStore: options => new AgentHistoryStore(options) }
