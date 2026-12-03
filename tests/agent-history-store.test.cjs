'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')

const { createAgentHistoryStore } = require('../src/main/services/agent-history-store.cjs')

function fixture(t, filesystem = fs) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nvcode-agent-history-test-'))
  const workspace = path.join(directory, 'project')
  const outside = path.join(directory, 'outside')
  const storage = path.join(directory, 'user-data', 'agent-history')
  fs.mkdirSync(workspace)
  fs.mkdirSync(outside)
  let selected = workspace
  const options = { directory: storage, getWorkspaceRoot: () => selected, fs: filesystem }
  const store = createAgentHistoryStore(options)
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return {
    directory, workspace, outside, storage, store,
    file: name => path.join(workspace, name),
    select: value => { selected = value },
    restart: () => createAgentHistoryStore(options),
  }
}

async function checkpoint(store, workspace, paths, label = 'Before agent turn') {
  const value = await store.createCheckpoint(workspace, { label, paths, meta: { conversationId: 'conversation-1', messageId: 'turn-1' } })
  assert.ok(value && typeof value.id === 'string' && value.id.length > 0, 'A persisted checkpoint identifier is required before mutation')
  return value
}

function assertRestored(result) {
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual(result.errors || [], [])
  assert.deepEqual(result.conflicts || [], [])
}

test('binary file bytes restore exactly after a persistent checkpoint survives restart', async t => {
  const f = fixture(t)
  const filename = f.file('binary.dat')
  const before = Buffer.from([0, 255, 128, 13, 10, 0, 195, 40, 254, 1])
  fs.writeFileSync(filename, before)
  const cp = await checkpoint(f.store, f.workspace, [filename])
  fs.writeFileSync(filename, Buffer.from([23, 0, 255, 4]))
  await f.store.finalizeCheckpoint(f.workspace, cp.id)

  const restarted = f.restart()
  assert.equal((await restarted.load(f.workspace)).checkpoints.some(item => item.id === cp.id), true)
  assertRestored(await restarted.restoreCheckpoints(f.workspace, [cp.id]))
  assert.deepEqual(fs.readFileSync(filename), before)
})

test('a turn can restore edited, deleted, and newly created files without losing empty or hidden directory entries', async t => {
  const f = fixture(t)
  const tree = f.file('nested')
  fs.mkdirSync(path.join(tree, '.hidden', 'empty'), { recursive: true })
  fs.writeFileSync(path.join(tree, '.env'), 'SECRET_NAME=existing\r\n')
  fs.writeFileSync(path.join(tree, '.hidden', 'image.bin'), Buffer.from([0, 255, 254, 128]))
  fs.writeFileSync(path.join(tree, 'deleted.txt'), 'restore deletion\n')
  const newFile = f.file('created.txt')
  const cp = await checkpoint(f.store, f.workspace, [{ path: tree, type: 'directory' }, newFile])

  fs.rmSync(tree, { recursive: true })
  fs.mkdirSync(path.join(tree, 'agent-created'), { recursive: true })
  fs.writeFileSync(path.join(tree, 'agent-created', 'new.txt'), 'agent output')
  fs.writeFileSync(newFile, 'brand new')
  await f.store.finalizeCheckpoint(f.workspace, cp.id)
  assertRestored(await f.store.restoreCheckpoints(f.workspace, [cp.id]))

  assert.equal(fs.readFileSync(path.join(tree, '.env'), 'utf8'), 'SECRET_NAME=existing\r\n')
  assert.deepEqual(fs.readFileSync(path.join(tree, '.hidden', 'image.bin')), Buffer.from([0, 255, 254, 128]))
  assert.equal(fs.statSync(path.join(tree, '.hidden', 'empty')).isDirectory(), true)
  assert.equal(fs.readFileSync(path.join(tree, 'deleted.txt'), 'utf8'), 'restore deletion\n')
  assert.equal(fs.existsSync(path.join(tree, 'agent-created')), false)
  assert.equal(fs.existsSync(newFile), false)
})

test('both sides of a move and subsequent additions join one checkpoint with their earliest before-state', async t => {
  const f = fixture(t)
  const source = f.file('original.bin'), destination = f.file('moved.bin'), later = f.file('later.txt')
  const bytes = Buffer.from([0, 254, 127, 13, 10])
  fs.writeFileSync(source, bytes)
  const cp = await checkpoint(f.store, f.workspace, [source, destination])
  fs.renameSync(source, destination)
  await f.store.finalizeCheckpoint(f.workspace, cp.id, [source, destination])
  await f.store.addCheckpointPaths(f.workspace, cp.id, [later, destination])
  fs.writeFileSync(later, 'created by a later tool')
  fs.writeFileSync(destination, 'changed after move')
  await f.store.finalizeCheckpoint(f.workspace, cp.id, [later, destination])

  assertRestored(await f.restart().restoreCheckpoints(f.workspace, [cp.id]))
  assert.deepEqual(fs.readFileSync(source), bytes)
  assert.equal(fs.existsSync(destination), false, 'Re-staging an already changed file must not replace its original missing state')
  assert.equal(fs.existsSync(later), false)
})

test('multiple checkpoints restore a chain of changes using their tracked after-state', async t => {
  const f = fixture(t)
  const filename = f.file('code.js')
  fs.writeFileSync(filename, 'version A\n')
  const first = await checkpoint(f.store, f.workspace, [filename], 'First turn')
  fs.writeFileSync(filename, 'version B\n')
  await f.store.finalizeCheckpoint(f.workspace, first.id)
  const second = await checkpoint(f.store, f.workspace, [filename], 'Second turn')
  fs.writeFileSync(filename, 'version C\n')
  await f.store.finalizeCheckpoint(f.workspace, second.id)

  assertRestored(await f.store.restoreCheckpoints(f.workspace, [second.id, first.id]))
  assert.equal(fs.readFileSync(filename, 'utf8'), 'version A\n')
})

test('durable conversations retain messages, statuses, model, tool results and checkpoint links per workspace', async t => {
  const f = fixture(t)
  const filename = f.file('code.js')
  fs.writeFileSync(filename, 'before')
  const cp = await checkpoint(f.store, f.workspace, [filename])
  const conversation = {
    id: 'conversation-1', title: 'Implement a feature', model: 'chosen-model', provider: 'local', status: 'complete',
    messages: [
      { id: 'turn-1', role: 'user', content: 'Change the code', checkpointId: cp.id },
      { id: 'reply-1', role: 'assistant', content: 'Updated the code.', status: 'complete', toolResults: [{ tool: 'write_file', status: 'done', path: filename }] },
    ],
  }
  await f.store.saveConversation(f.workspace, conversation)
  const loaded = await f.restart().load(f.workspace)
  const restored = loaded.conversations.find(item => item.id === conversation.id)
  assert.equal(restored.model, conversation.model)
  assert.equal(restored.status, 'complete')
  assert.deepEqual(restored.messages, conversation.messages)
  assert.equal(loaded.checkpoints.find(item => item.id === cp.id).meta.conversationId, conversation.id)

  const otherProject = path.join(f.outside, 'other-project')
  fs.mkdirSync(otherProject)
  f.select(otherProject)
  const other = await f.store.load(otherProject)
  assert.deepEqual(other.conversations, [])
  assert.deepEqual(other.checkpoints, [])
  f.select(f.workspace)
  assert.equal((await f.store.load(f.workspace)).conversations.length, 1)
})

test('later manual edits cause a restore conflict and preserve every file and the conversation', async t => {
  const f = fixture(t)
  const left = f.file('first.js'), right = f.file('second.js')
  fs.writeFileSync(left, 'first before')
  fs.writeFileSync(right, 'second before')
  const cp = await checkpoint(f.store, f.workspace, [left, right])
  fs.writeFileSync(left, 'first agent')
  fs.writeFileSync(right, 'second agent')
  await f.store.finalizeCheckpoint(f.workspace, cp.id)
  await f.store.saveConversation(f.workspace, { id: 'conversation-1', messages: [{ role: 'user', content: 'Keep history', checkpointId: cp.id }] })
  fs.writeFileSync(right, 'later manual work')

  const result = await f.store.restoreCheckpoints(f.workspace, [cp.id])
  assert.equal(result.success, false)
  assert.ok((result.conflicts || []).length > 0, 'The UI needs a concrete conflict report')
  assert.equal(fs.readFileSync(left, 'utf8'), 'first agent', 'A conflict must preflight the whole restore before touching another file')
  assert.equal(fs.readFileSync(right, 'utf8'), 'later manual work')
  const saved = await f.restart().load(f.workspace)
  assert.equal(saved.conversations.length, 1)
  assert.equal(saved.checkpoints.some(item => item.id === cp.id), true)
})

test('untracked files added later inside an agent-created directory prevent its recursive deletion', async t => {
  const f = fixture(t)
  const tree = f.file('created-directory')
  const cp = await checkpoint(f.store, f.workspace, [{ path: tree, type: 'directory' }])
  fs.mkdirSync(tree)
  fs.writeFileSync(path.join(tree, 'agent.txt'), 'agent output')
  await f.store.finalizeCheckpoint(f.workspace, cp.id)
  fs.writeFileSync(path.join(tree, 'manual.txt'), 'later user work')

  const result = await f.store.restoreCheckpoints(f.workspace, [cp.id])
  assert.equal(result.success, false)
  assert.ok((result.conflicts || []).length > 0)
  assert.equal(fs.readFileSync(path.join(tree, 'manual.txt'), 'utf8'), 'later user work')
  assert.equal(fs.readFileSync(path.join(tree, 'agent.txt'), 'utf8'), 'agent output')
})

test('a read failure is not persisted as a missing file checkpoint', async t => {
  let denied
  const filesystem = Object.assign({}, fs, {
    readFileSync(filename, ...args) {
      if (denied && path.resolve(String(filename)) === denied) {
        throw Object.assign(new Error('Snapshot read denied'), { code: 'EACCES' })
      }
      return fs.readFileSync(filename, ...args)
    },
  })
  const f = fixture(t, filesystem)
  denied = f.file('unreadable.bin')
  fs.writeFileSync(denied, Buffer.from([0, 255, 128]))
  await assert.rejects(async () => checkpoint(f.store, f.workspace, [denied]), /denied|EACCES|read/i)
  assert.deepEqual((await f.store.load(f.workspace)).checkpoints, [])
  assert.deepEqual(fs.readFileSync(denied), Buffer.from([0, 255, 128]))
})

test('a failed restore reports failure and rolls back already applied files without erasing history', async t => {
  let workspace, failWrites = false, injected = false
  const descriptors = new Map()
  const filesystem = Object.assign({}, fs, {
    openSync(filename, ...args) {
      const descriptor = fs.openSync(filename, ...args)
      descriptors.set(descriptor, String(filename))
      return descriptor
    },
    closeSync(descriptor) {
      descriptors.delete(descriptor)
      return fs.closeSync(descriptor)
    },
    writeFileSync(filename, data, ...args) {
      const destination = typeof filename === 'number' ? descriptors.get(filename) : String(filename)
      const relative = workspace && destination ? path.relative(workspace, path.resolve(destination)) : '..'
      if (failWrites && !injected && relative && !relative.startsWith('..') && !path.isAbsolute(relative)
          && Buffer.from(data).equals(Buffer.from('before-second'))) {
        injected = true
        throw Object.assign(new Error('Injected restore disk write failure'), { code: 'EIO' })
      }
      return fs.writeFileSync(filename, data, ...args)
    },
  })
  const f = fixture(t, filesystem)
  workspace = f.workspace
  const left = f.file('first.txt'), right = f.file('second.txt')
  fs.writeFileSync(left, 'before-first')
  fs.writeFileSync(right, 'before-second')
  const cp = await checkpoint(f.store, f.workspace, [left, right])
  fs.writeFileSync(left, 'after-first')
  fs.writeFileSync(right, 'after-second')
  await f.store.finalizeCheckpoint(f.workspace, cp.id)
  await f.store.saveConversation(f.workspace, { id: 'conversation-1', messages: [{ role: 'assistant', content: 'Preserve this response', checkpointId: cp.id }] })
  failWrites = true

  const result = await f.store.restoreCheckpoints(f.workspace, [cp.id])
  assert.equal(injected, true, 'The fixture must exercise an actual restore write failure')
  assert.equal(result.success, false)
  assert.ok((result.errors || []).length > 0, 'A failed restore must expose its concrete error')
  assert.equal(fs.readFileSync(left, 'utf8'), 'after-first')
  assert.equal(fs.readFileSync(right, 'utf8'), 'after-second')
  const saved = await f.restart().load(f.workspace)
  assert.equal(saved.conversations[0].messages[0].content, 'Preserve this response')
  assert.equal(saved.checkpoints.some(item => item.id === cp.id), true)
})

test('restoring a newly created nested file also removes its previously missing parent directories', async t => {
  const f = fixture(t)
  const filename = f.file(path.join('new-parent', 'nested', 'created.txt'))
  const cp = await checkpoint(f.store, f.workspace, [filename])
  fs.mkdirSync(path.dirname(filename), { recursive: true })
  fs.writeFileSync(filename, 'new code')
  await f.store.finalizeCheckpoint(f.workspace, cp.id)

  assertRestored(await f.restart().restoreCheckpoints(f.workspace, [cp.id]))
  assert.equal(fs.existsSync(f.file('new-parent')), false)
})

test('a later user file in an implicit new parent blocks the whole restore instead of deleting user work', async t => {
  const f = fixture(t)
  const filename = f.file(path.join('new-parent', 'nested', 'created.txt'))
  const cp = await checkpoint(f.store, f.workspace, [filename])
  fs.mkdirSync(path.dirname(filename), { recursive: true })
  fs.writeFileSync(filename, 'agent output')
  await f.store.finalizeCheckpoint(f.workspace, cp.id)
  const userFile = f.file(path.join('new-parent', 'manual.txt'))
  fs.writeFileSync(userFile, 'later user work')

  const result = await f.store.restoreCheckpoints(f.workspace, [cp.id])
  assert.equal(result.success, false)
  assert.ok(result.conflicts.length > 0)
  assert.equal(fs.readFileSync(userFile, 'utf8'), 'later user work')
  assert.equal(fs.readFileSync(filename, 'utf8'), 'agent output')
})

test('failed atomic conversation replacement preserves the previous complete history after restart', async t => {
  let failNextCommit = false, injected = false
  const filesystem = Object.assign({}, fs, {
    renameSync(source, destination) {
      if (failNextCommit && path.basename(String(destination)) === 'index.json') {
        failNextCommit = false
        injected = true
        throw Object.assign(new Error('Injected atomic history commit failure'), { code: 'EIO' })
      }
      return fs.renameSync(source, destination)
    },
  })
  const f = fixture(t, filesystem)
  const saved = { id: 'conversation-1', title: 'Original conversation', model: 'original-model', messages: [{ role: 'assistant', content: 'Persisted complete answer', status: 'complete' }] }
  await f.store.saveConversation(f.workspace, saved)
  failNextCommit = true
  await assert.rejects(async () => f.store.saveConversation(f.workspace, { ...saved, title: 'Interrupted update', messages: [] }), /commit|EIO|failure/i)

  assert.equal(injected, true)
  const history = await f.restart().load(f.workspace)
  assert.equal(history.conversations.length, 1)
  assert.equal(history.conversations[0].title, saved.title)
  assert.deepEqual(history.conversations[0].messages, saved.messages)
  assert.equal(history.conversations[0].model, saved.model)
})

test('checkpoint paths stay inside the currently selected workspace and cannot target repository metadata', async t => {
  const f = fixture(t)
  const external = path.join(f.outside, 'private.txt')
  fs.writeFileSync(external, 'outside data')
  await assert.rejects(async () => checkpoint(f.store, f.workspace, [external]), /outside|fuera|proyecto|workspace/i)
  await assert.rejects(async () => checkpoint(f.store, f.workspace, [path.join(f.workspace, '.git', 'hooks', 'post-checkout')]), /\.git|metadata|metadatos/i)
  f.select(f.outside)
  await assert.rejects(async () => f.store.load(f.workspace), /selected|abiert|proyecto|workspace/i)
  assert.equal(fs.readFileSync(external, 'utf8'), 'outside data')
})

test('a directory symlink cannot cause a checkpoint or restore to traverse outside the workspace', async t => {
  const f = fixture(t)
  const secret = path.join(f.outside, 'external.bin')
  fs.writeFileSync(secret, Buffer.from([0, 255, 123]))
  const link = f.file('linked-directory')
  try { fs.symlinkSync(f.outside, link, process.platform === 'win32' ? 'junction' : 'dir') }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) { t.skip('This environment cannot create directory links'); return }
    throw error
  }
  await assert.rejects(async () => checkpoint(f.store, f.workspace, [{ path: link, type: 'directory' }]), /link|enlace|outside|fuera|proyecto|workspace/i)
  assert.deepEqual(fs.readFileSync(secret), Buffer.from([0, 255, 123]))
})

test('an explicit workspace profile restores hidden source files while excluding generated output and Git metadata', async t => {
  const f = fixture(t)
  const binary = f.file('source.bin')
  const originalBytes = Buffer.from([0, 255, 128, 13, 10, 195, 40])
  fs.writeFileSync(f.file('.env'), 'EXISTING_SETTING=yes\r\n')
  fs.writeFileSync(binary, originalBytes)
  for (const directory of ['.git', 'node_modules', 'dist']) {
    fs.mkdirSync(f.file(directory))
    fs.writeFileSync(f.file(path.join(directory, 'preserved.txt')), `${directory} before`)
  }
  const cp = await checkpoint(f.store, f.workspace, [{ path: f.workspace, type: 'directory', exclude: ['.git', 'node_modules', 'dist'] }])
  fs.writeFileSync(f.file('.env'), 'AGENT_SETTING=changed\n')
  fs.writeFileSync(binary, Buffer.from([17, 18, 19]))
  fs.writeFileSync(f.file('created-source.js'), 'agent source')
  await f.store.finalizeCheckpoint(f.workspace, cp.id)

  // These changes happen after the agent's after-state and must neither conflict
  // with the source rollback nor be overwritten by it.
  for (const directory of ['.git', 'node_modules', 'dist']) {
    fs.writeFileSync(f.file(path.join(directory, 'preserved.txt')), `${directory} later`)
    fs.writeFileSync(f.file(path.join(directory, 'later-output.txt')), 'new generated output')
  }
  assertRestored(await f.restart().restoreCheckpoints(f.workspace, [cp.id]))

  assert.equal(fs.readFileSync(f.file('.env'), 'utf8'), 'EXISTING_SETTING=yes\r\n')
  assert.deepEqual(fs.readFileSync(binary), originalBytes)
  assert.equal(fs.existsSync(f.file('created-source.js')), false)
  for (const directory of ['.git', 'node_modules', 'dist']) {
    assert.equal(fs.readFileSync(f.file(path.join(directory, 'preserved.txt')), 'utf8'), `${directory} later`)
    assert.equal(fs.readFileSync(f.file(path.join(directory, 'later-output.txt')), 'utf8'), 'new generated output')
  }
})

test('capturing an ancestor after a file edit preserves the earliest child snapshot before a later directory deletion', async t => {
  const f = fixture(t)
  const directory = f.file('source'), originalFile = path.join(directory, 'first.bin'), sibling = path.join(directory, 'second.txt')
  fs.mkdirSync(directory)
  const originalBytes = Buffer.from([0, 255, 254, 128])
  fs.writeFileSync(originalFile, originalBytes)
  fs.writeFileSync(sibling, 'original sibling')
  const cp = await checkpoint(f.store, f.workspace, [originalFile])
  fs.writeFileSync(originalFile, 'agent first edit')
  await f.store.finalizeCheckpoint(f.workspace, cp.id, [originalFile])

  await f.store.addCheckpointPaths(f.workspace, cp.id, [{ path: directory, type: 'directory' }])
  fs.rmSync(directory, { recursive: true })
  await f.store.finalizeCheckpoint(f.workspace, cp.id)
  assertRestored(await f.restart().restoreCheckpoints(f.workspace, [cp.id]))

  assert.deepEqual(fs.readFileSync(originalFile), originalBytes, 'Adding an ancestor must retain the child state captured before the first tool')
  assert.equal(fs.readFileSync(sibling, 'utf8'), 'original sibling')
})

test('a corrupt saved blob aborts the whole restore before any project file changes', async t => {
  const f = fixture(t)
  const original = Buffer.from([0, 255, 1, 127, 128])
  const first = f.file('first.bin'), second = f.file('second.txt')
  fs.writeFileSync(first, original)
  fs.writeFileSync(second, 'second before')
  const cp = await checkpoint(f.store, f.workspace, [first, second])
  fs.writeFileSync(first, 'first after')
  fs.writeFileSync(second, 'second after')
  await f.store.finalizeCheckpoint(f.workspace, cp.id)
  const workspaceStore = fs.readdirSync(f.storage).map(name => path.join(f.storage, name)).find(filename => fs.statSync(filename).isDirectory())
  const blob = path.join(workspaceStore, 'blobs', crypto.createHash('sha256').update(original).digest('hex'))
  assert.equal(fs.existsSync(blob), true, 'The fixture must corrupt an actual persisted before-state blob')
  fs.writeFileSync(blob, 'corrupt bytes')

  const result = await f.restart().restoreCheckpoints(f.workspace, [cp.id])
  assert.equal(result.success, false)
  assert.ok(result.errors.some(error => /dañad|corrupt|binary|binari/i.test(error)), JSON.stringify(result))
  assert.equal(fs.readFileSync(first, 'utf8'), 'first after')
  assert.equal(fs.readFileSync(second, 'utf8'), 'second after')
  assert.equal((await f.store.load(f.workspace)).checkpoints.some(item => item.id === cp.id), true)
})

test('a checkpoint without a durable after-state refuses restoration and preserves the current file', async t => {
  const f = fixture(t)
  const filename = f.file('pending.js')
  fs.writeFileSync(filename, 'before')
  const cp = await checkpoint(f.store, f.workspace, [filename])
  fs.writeFileSync(filename, 'unfinalized agent change')

  const result = await f.restart().restoreCheckpoints(f.workspace, [cp.id])
  assert.equal(result.success, false)
  assert.ok(result.errors.some(error => /posterior|after|estado/i.test(error)), JSON.stringify(result))
  assert.equal(fs.readFileSync(filename, 'utf8'), 'unfinalized agent change')
  assert.equal((await f.store.load(f.workspace)).checkpoints.some(item => item.id === cp.id), true)
})

for (const order of ['profile-first', 'explicit-first']) {
  test(`an explicitly tracked excluded binary keeps its earliest before-state with ${order} capture`, async t => {
    const f = fixture(t)
    const source = f.file('source.js')
    const dependency = f.file(path.join('node_modules', 'pkg', 'file.bin'))
    const untouched = f.file(path.join('node_modules', 'pkg', 'other.txt'))
    const originalBytes = Buffer.from([0, 255, 128, 13, 10, 195, 40, 254])
    fs.mkdirSync(path.dirname(dependency), { recursive: true })
    fs.writeFileSync(source, 'source before')
    fs.writeFileSync(dependency, originalBytes)
    fs.writeFileSync(untouched, 'untracked dependency before')
    const profile = { path: f.workspace, type: 'directory', exclude: ['.git', 'node_modules', 'dist'] }
    const initial = order === 'profile-first' ? [profile] : [dependency]
    const cp = await checkpoint(f.store, f.workspace, initial)

    if (order === 'explicit-first') {
      fs.writeFileSync(dependency, 'first binary mutation')
      await f.store.finalizeCheckpoint(f.workspace, cp.id, [dependency])
      await f.store.addCheckpointPaths(f.workspace, cp.id, [profile])
    } else {
      await f.store.addCheckpointPaths(f.workspace, cp.id, [dependency])
    }
    fs.writeFileSync(source, 'source agent change')
    fs.writeFileSync(dependency, 'final binary mutation')
    await f.store.finalizeCheckpoint(f.workspace, cp.id)
    // Later changes in the rest of the excluded dependency directory remain
    // outside this explicit opt-in file and must survive without a false conflict.
    fs.writeFileSync(untouched, 'later untracked dependency work')
    fs.writeFileSync(f.file(path.join('node_modules', 'pkg', 'new-untracked.txt')), 'later generated output')

    assertRestored(await f.restart().restoreCheckpoints(f.workspace, [cp.id]))
    assert.equal(fs.readFileSync(source, 'utf8'), 'source before')
    assert.deepEqual(fs.readFileSync(dependency), originalBytes)
    assert.equal(fs.readFileSync(untouched, 'utf8'), 'later untracked dependency work')
    assert.equal(fs.readFileSync(f.file(path.join('node_modules', 'pkg', 'new-untracked.txt')), 'utf8'), 'later generated output')
  })
}
