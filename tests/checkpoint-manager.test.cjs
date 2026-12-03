const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function manager(api) {
  const source = fs.readFileSync('src/renderer/utils/checkpoint-manager.js', 'utf8').replace(/^export /gm, '')
  const context = { window: { api } }
  vm.runInNewContext(source + '\nthis.client = new CheckpointManager()', context)
  return context.client
}

test('checkpoint creation is durable before success and failed capture keeps staged paths for retry', async () => {
  const commit = deferred(), calls = []
  let fail = true
  const client = manager({
    agentHistoryLoad: async () => ({ checkpoints: [] }),
    agentCheckpointCreate: async (workspace, payload) => {
      calls.push({ workspace, payload })
      if (fail) throw new Error('Disk full')
      return commit.promise
    },
  })
  await client.setWorkspace('/project')
  client.stageFile('/project/a.bin')
  await assert.rejects(client.createCheckpoint('Before'), /Disk full/)
  assert.equal(client.getAll().length, 0)
  fail = false
  const capture = client.createCheckpoint('Before')
  let settled = false
  capture.then(() => { settled = true })
  await Promise.resolve()
  assert.equal(settled, false)
  assert.equal(calls[1].payload.paths[0].path, '/project/a.bin')
  commit.resolve({ id: 'cp1', entries: [{ path: '/project/a.bin' }], status: 'capturing' })
  assert.equal(await capture, 'cp1')
  assert.equal(client.getById('cp1').status, 'capturing')
})

test('a stale workspace load or checkpoint cannot replace the newly selected project', async () => {
  const oldLoad = deferred(), create = deferred()
  const client = manager({
    agentHistoryLoad: workspace => workspace === '/old' ? oldLoad.promise : Promise.resolve({ checkpoints: [{ id: 'new' }] }),
    agentCheckpointCreate: () => create.promise,
  })
  const loading = client.setWorkspace('/old')
  await client.setWorkspace('/new')
  oldLoad.resolve({ checkpoints: [{ id: 'old' }] })
  await loading
  assert.equal(client.getAll()[0].id, 'new')
  client.stageFile('/new/one.txt')
  const capturing = client.createCheckpoint('One')
  await client.setWorkspace('/third')
  create.resolve({ id: 'late' })
  await assert.rejects(capturing, /proyecto cambió/)
  assert.equal(client.getById('late'), null)
})

test('main-process finalization and conflict-aware multi-restore preserve the local checkpoint on failure', async () => {
  const calls = []
  const client = manager({
    agentHistoryLoad: async () => ({ checkpoints: [{ id: 'cp1', status: 'capturing' }] }),
    agentCheckpointFinalize: async (...args) => { calls.push(args); return { id: 'cp1', status: 'ready' } },
    agentCheckpointRestore: async () => ({ success: false, errors: ['Changed manually'], conflicts: [{ path: 'a' }], restored: [], deleted: [] }),
  })
  await client.setWorkspace('/project')
  await client.captureAfter('cp1', ['/project/a'])
  assert.equal(calls[0][0], '/project')
  assert.equal(calls[0][1], 'cp1')
  assert.equal(calls[0][2][0], '/project/a')
  assert.equal(client.getById('cp1').status, 'ready')
  const result = await client.restoreMany(['cp1'])
  assert.equal(result.success, false)
  assert.equal(client.getById('cp1').status, 'ready')
})

test('no unsafe renderer fallback runs when the durable API is missing or journal recovery is pending', async () => {
  const unavailable = manager({})
  await assert.rejects(unavailable.setWorkspace('/project'), /no está disponible/)
  const interrupted = manager({ agentHistoryLoad: async () => ({ checkpoints: [{ id: 'kept' }], restoreRecoveryRequired: true }) })
  await assert.rejects(interrupted.setWorkspace('/project'), /interrumpida/)
  assert.equal(interrupted.getById('kept').id, 'kept')
})
