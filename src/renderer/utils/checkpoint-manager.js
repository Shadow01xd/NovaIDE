// The main process owns binary snapshots, atomic persistence and guarded restore.
// This client deliberately does not fall back to unsafe UTF-8/localStorage copies.
export class CheckpointManager {
  constructor() {
    this.checkpoints = []
    this._staged = []
    this.workspacePath = null
    this._loadedWorkspace = null
    this._generation = 0
  }

  _api(name) {
    const method = window.api?.[name]
    if (typeof method !== 'function') throw new Error('El almacén de historial del agente no está disponible. Reinicia NVCode.')
    if (!this.workspacePath) throw new Error('Abre una carpeta de proyecto antes de crear un checkpoint.')
    return method
  }

  async setWorkspace(workspacePath) {
    const normalized = workspacePath || null
    if (normalized === this.workspacePath && this._loadedWorkspace === normalized) return
    this.workspacePath = normalized
    this._staged = []
    this.checkpoints = []
    this._loadedWorkspace = null
    const generation = ++this._generation
    if (!normalized) return
    const result = await this._api('agentHistoryLoad')(normalized)
    if (generation !== this._generation) return
    this.checkpoints = result.checkpoints || []
    if (result.restoreRecoveryRequired) throw new Error('Una restauración quedó interrumpida; conserva el historial y revisa el registro de recuperación antes de modificar archivos.')
    this._loadedWorkspace = normalized
  }

  async loadFromDisk() {
    this._loadedWorkspace = null
    return this.setWorkspace(this.workspacePath)
  }

  // Older callers may await persist; all actual changes are already committed
  // by a main-process method before their promise resolves.
  async persist() {}

  stageFile(filePath) { this._stage(filePath, 'file') }
  stageDirectory(dirPath, options = {}) { this._stage(dirPath, 'directory', options) }
  _stage(filePath, type, options = {}) {
    if (!filePath) return
    const previous = this._staged.find(item => item.path === filePath)
    if (previous) Object.assign(previous, { type, ...options })
    else this._staged.push({ path: filePath, type, ...options })
  }

  _replace(checkpoint) {
    if (!checkpoint) return null
    const index = this.checkpoints.findIndex(item => item.id === checkpoint.id)
    if (index < 0) this.checkpoints.push(checkpoint)
    else this.checkpoints[index] = checkpoint
    return checkpoint.id
  }

  async createCheckpoint(label, meta = {}) {
    const staged = this._staged.splice(0)
    if (!staged.length) return null
    const generation = this._generation
    try {
      const checkpoint = await this._api('agentCheckpointCreate')(this.workspacePath, { label, meta, paths: staged })
      if (generation !== this._generation) throw new Error('El proyecto cambió durante la captura; no se puede ejecutar la modificación.')
      return this._replace(checkpoint)
    } catch (error) {
      if (generation === this._generation) this._staged.unshift(...staged)
      throw error
    }
  }

  async addToCheckpoint(id, filePath, type = 'file', options = {}) {
    const generation = this._generation
    const checkpoint = await this._api('agentCheckpointAddPaths')(this.workspacePath, id, [{ path: filePath, type, ...options }])
    if (generation !== this._generation) throw new Error('El proyecto cambió durante la captura del checkpoint.')
    this._replace(checkpoint)
  }

  async finalizeCheckpoint(id, paths) {
    if (!id) return null
    const generation = this._generation
    const checkpoint = await this._api('agentCheckpointFinalize')(this.workspacePath, id, paths)
    if (generation !== this._generation) throw new Error('El proyecto cambió durante la captura del resultado.')
    this._replace(checkpoint)
    return checkpoint
  }
  captureAfter(id, paths) { return this.finalizeCheckpoint(id, paths) }

  async restoreCheckpoints(ids) {
    const generation = this._generation
    const result = await this._api('agentCheckpointRestore')(this.workspacePath, ids)
    if (generation !== this._generation) throw new Error('El proyecto cambió durante la restauración.')
    if (result.success) await this.loadFromDisk()
    return result
  }
  restoreMany(ids) { return this.restoreCheckpoints(ids) }
  restoreCheckpoint(id) { return this.restoreCheckpoints([id]) }

  async setEntryStats(id, filePath, added, removed) {
    const generation = this._generation
    const checkpoint = await this._api('agentCheckpointStats')(this.workspacePath, id, filePath, added, removed)
    if (generation === this._generation) this._replace(checkpoint)
  }

  async setCheckpointMeta(id, meta = {}) {
    const generation = this._generation
    const checkpoint = await this._api('agentCheckpointMeta')(this.workspacePath, id, meta)
    if (generation === this._generation) this._replace(checkpoint)
  }

  getAll() { return [...this.checkpoints].reverse() }
  getById(id) { return this.checkpoints.find(checkpoint => checkpoint.id === id) || null }
  remove(id) { return this.removeMany([id]) }
  async removeMany(ids = []) {
    if (!ids.length) return
    const generation = this._generation
    await this._api('agentCheckpointRemove')(this.workspacePath, ids)
    if (generation === this._generation) this.checkpoints = this.checkpoints.filter(item => !ids.includes(item.id))
  }
  async clear() {
    const generation = this._generation
    await this._api('agentCheckpointClear')(this.workspacePath)
    if (generation === this._generation) { this.checkpoints = []; this._staged = [] }
  }
}

export const checkpointManager = new CheckpointManager()
