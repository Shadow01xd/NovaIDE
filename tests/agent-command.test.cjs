'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const net = require('node:net')
const childProcess = require('node:child_process')
const { EventEmitter } = require('node:events')

const flush = async () => { for (let index = 0; index < 12; index++) await Promise.resolve() }
function commandSource() {
  const source = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8')
  const first = source.indexOf('// Versión con output')
  const last = source.indexOf('// ── Helper: streaming SSE', first)
  assert.ok(first >= 0 && last > first, 'The command IPC handlers must remain a bounded extractable region')
  return source.slice(first, last)
}

function sender() {
  let destroyed = false
  const owner = new EventEmitter()
  owner.sent = []
  owner.isDestroyed = () => destroyed
  owner.send = (...args) => { if (destroyed) throw new Error('Destroyed sender must not receive IPC'); owner.sent.push(args) }
  owner.destroy = () => { destroyed = true; owner.emit('destroyed') }
  return owner
}

function runtime({ platform = 'win32', real = false, cwd = '/project' } = {}) {
  const handlers = new Map(), processes = [], launches = [], sockets = [], timers = new Map(), kills = []
  let now = 0, sequence = 0, pid = 5000
  const owner = sender()
  function spawn(command, args = [], options = {}) {
    launches.push({ command, args, options })
    if (real) {
      const process = childProcess.spawn(command, args, options)
      processes.push(process)
      return process
    }
    const process = new EventEmitter()
    process.pid = ++pid
    process.stdout = new EventEmitter()
    process.stderr = new EventEmitter()
    process.kill = signal => { kills.push([process.pid, signal]); return true }
    process.unref = () => {}
    processes.push(process)
    return process
  }
  const fakeNet = {
    createConnection(options, listener) {
      const socket = new EventEmitter()
      socket.options = options
      socket.setTimeout = (duration, callback) => { socket.timeout = duration; if (callback) socket.once('timeout', callback); return socket }
      socket.destroy = () => { socket.destroyed = true; return socket }
      socket.end = () => { socket.destroyed = true; return socket }
      socket.unref = () => socket
      if (listener) socket.once('connect', listener)
      sockets.push(socket)
      return socket
    },
  }
  fakeNet.connect = fakeNet.createConnection
  const filesystem = real ? fs : Object.assign({}, fs, {
    statSync(filename, ...args) {
      if (path.resolve(String(filename)) === path.resolve(cwd)) return { isDirectory: () => true }
      return fs.statSync(filename, ...args)
    },
  })
  const context = {
    ipcMain: { handle(channel, callback) { handlers.set(channel, callback) } },
    require(name) {
      if (['child_process', 'node:child_process'].includes(name)) return { spawn }
      if (['net', 'node:net'].includes(name)) return real ? net : fakeNet
      if (['fs', 'node:fs'].includes(name)) return filesystem
      if (['path', 'node:path'].includes(name)) return path
      throw new Error('Unexpected require: ' + name)
    },
    process: { platform, env: process.env, kill: (target, signal) => { kills.push([target, signal]); if (real) return process.kill(target, signal); return true } },
    Buffer, TextDecoder, URL, fs: filesystem, path,
    getCommandRejection: () => null,
    workspaceGuard: { getWorkspaceRoot: () => cwd, checkPaths: () => null, resolvePath: filename => filename },
    guard: () => null,
    console: { warn() {}, log() {}, error() {} },
    setTimeout: real ? setTimeout : (callback, delay) => { const id = ++sequence; timers.set(id, { callback, at: now + delay }); return id },
    clearTimeout: real ? clearTimeout : id => timers.delete(id),
  }
  vm.runInNewContext(commandSource() + '\nthis.servers = _runningServers', context)
  return {
    owner, handlers, launches, processes, sockets, timers, kills, servers: context.servers,
    run: (command, reqId = 'request-1', eventOwner = owner) => handlers.get('agent:runCommandLive')({ sender: eventOwner }, command, cwd, reqId),
    stop: (reqId = 'request-1', eventOwner = owner) => handlers.get('agent:killServer')({ sender: eventOwner }, reqId),
    finishTreeKill() {
      const launchIndex = launches.findLastIndex(item => item.command === 'taskkill')
      assert.ok(launchIndex >= 0, 'The command must actually launch a process-tree terminator')
      processes[launchIndex].emit('close', 0)
    },
    advance(milliseconds) {
      const target = now + milliseconds
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
        if (!next) break
        now = next[1].at
        timers.delete(next[0])
        next[1].callback()
      }
      now = target
    },
  }
}

test('normal commands settle from their real exit code and preserve stdout and stderr', async () => {
  const f = runtime()
  const pending = f.run('node -e "process.exit(7)"')
  const child = f.processes[0]
  child.stdout.emit('data', Buffer.from('output\n'))
  child.stderr.emit('data', Buffer.from('actual failure\n'))
  child.emit('close', 7)
  const result = await pending

  assert.equal(result.success, false)
  assert.equal(result.exitCode, 7)
  assert.equal(result.stdout, 'output')
  assert.match(result.stderr, /actual failure/)
  assert.equal(f.launches[0].options.shell, true)
  assert.equal(f.launches[0].options.windowsHide, true)
  assert.equal(f.servers.size, 0)
  assert.equal(f.timers.size, 0)
})

test('a server URL is not success until a real TCP connection confirms its announced port', async () => {
  const f = runtime()
  let settled = false
  const pending = f.run('npm run dev').then(value => { settled = true; return value })
  const child = f.processes[0]
  child.stdout.emit('data', Buffer.from('Local: http://localhost:5173/\n'))
  await flush()
  f.advance(600)
  await flush()
  assert.equal(settled, false, 'Printing a URL cannot fabricate a ready server')
  assert.ok(f.sockets.length > 0, 'Readiness must probe the reported TCP port')
  const socket = f.sockets.at(-1)
  assert.equal(socket.options.host, '127.0.0.1')
  assert.equal(socket.options.port, 5173)
  socket.emit('connect')
  const result = await pending
  assert.equal(result.success, true)
  assert.equal(result.isServer, true)
  assert.equal(result.port, 5173)
  assert.equal(f.servers.has('request-1'), true, 'A ready server must remain stoppable')
  assert.ok(f.owner.sent.some(([channel, payload]) => channel === 'agent:serverPort' && payload.port === 5173))
  child.emit('close', 0)
  assert.equal(f.servers.has('request-1'), false)
})

test('an unready server deadline fails and terminates its process tree instead of claiming success', async () => {
  const f = runtime()
  const pending = f.run('npm run dev')
  f.processes[0].stdout.emit('data', Buffer.from('starting without a listening port\n'))
  f.advance(25000)
  f.finishTreeKill()
  const result = await pending

  assert.equal(result.success, false)
  assert.notEqual(result.exitCode, 0)
  const kill = f.launches.find(item => item.command === 'taskkill')
  assert.ok(kill)
  assert.deepEqual([...kill.args], ['/PID', String(f.processes[0].pid), '/T', '/F'])
  assert.equal(kill.options.windowsHide, true)
  f.processes[0].emit('close', null, 'SIGTERM')
  assert.equal(f.servers.has('request-1'), false)
})

test('only the owner can stop a retained ready server and a duplicate request cannot replace it', async () => {
  const f = runtime()
  const pending = f.run('npm run dev')
  const child = f.processes[0]
  child.stdout.emit('data', Buffer.from('http://127.0.0.1:4321\n'))
  await flush()
  f.sockets.at(-1).emit('connect')
  await pending
  const before = f.launches.length
  const duplicate = await f.run('npm run dev')
  assert.equal(duplicate.success, false)
  assert.equal(f.launches.length, before)
  assert.equal((await f.stop('request-1', sender())).success, false)
  assert.equal(f.launches.length, before, 'A stale or unrelated owner cannot kill another renderer\'s command')
  const stopped = f.stop()
  f.finishTreeKill()
  assert.equal((await stopped).success, true)
  assert.equal(f.servers.has('request-1'), false)
  assert.ok(f.launches.some(item => item.command === 'taskkill'))
  child.emit('close', null)
})

test('invalid request identifiers are rejected before creating a subprocess', async () => {
  const f = runtime()
  for (const id of ['', '   ', null, 42, { id: 'structured' }]) {
    const pending = f.run('npm run dev', id)
    assert.equal(f.launches.length, 0, `Invalid request ${String(id)} must be rejected synchronously before spawn`)
    const result = await pending
    assert.equal(result.success, false, String(id))
  }
  assert.equal(f.launches.length, 0)
})

test('closing the owning renderer kills active commands and prevents late IPC output', async () => {
  const f = runtime()
  const pending = f.run('node -e "setInterval(()=>{},1000)"')
  const child = f.processes[0]
  child.stdout.emit('data', Buffer.from('before owner close\n'))
  const sentBefore = f.owner.sent.length
  f.owner.destroy()
  child.stdout.emit('data', Buffer.from('late output'))
  child.stderr.emit('data', Buffer.from('late error'))
  f.finishTreeKill()
  const result = await pending

  assert.equal(result.success, false)
  assert.equal(f.owner.sent.length, sentBefore)
  assert.ok(f.launches.some(item => item.command === 'taskkill'))
  child.emit('close', null)
  assert.equal(f.timers.size, 0)
})

test('combined command output is bounded even when a process keeps emitting large chunks', async () => {
  const f = runtime()
  const pending = f.run('node verbose.js')
  const child = f.processes[0]
  child.stdout.emit('data', Buffer.alloc(3 * 1024 * 1024, 'x'))
  child.stderr.emit('data', Buffer.alloc(1024 * 1024, 'e'))
  child.stdout.emit('data', Buffer.alloc(1024 * 1024, 'y'))
  child.emit('close', 0)
  const result = await pending

  assert.equal(result.success, true)
  assert.ok(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) <= 2 * 1024 * 1024 + 256)
  const streamed = f.owner.sent.filter(([channel]) => channel === 'agent:cmdOutput').reduce((bytes, [, payload]) => bytes + Buffer.byteLength(payload.data || ''), 0)
  assert.ok(streamed <= 2 * 1024 * 1024 + 256, 'Bounded retention must also stop flooding the renderer after truncation')
})

test('POSIX commands use a process group so timeout can terminate descendants', async () => {
  const f = runtime({ platform: 'linux' })
  const pending = f.run('npm run dev')
  const child = f.processes[0]
  assert.equal(f.launches[0].options.detached, true)
  f.advance(25000)
  child.emit('close', null, 'SIGTERM')
  const result = await pending
  assert.equal(result.success, false)
  assert.ok(f.kills.some(([pid, signal]) => pid === -child.pid && signal === 'SIGTERM'))
})

test('a TCP connect callback queued after the startup deadline cannot turn a timed-out server into success', async () => {
  const f = runtime()
  const pending = f.run('npm run dev')
  const child = f.processes[0]
  child.stdout.emit('data', Buffer.from('http://localhost:5173\n'))
  const probe = f.sockets.at(-1)
  assert.ok(probe)
  f.advance(25000)
  assert.ok(f.launches.some(item => item.command === 'taskkill'))
  // Native sockets may already have a connect event queued when the deadline
  // destroys them. That event must lose to the in-progress stop operation.
  probe.emit('connect')
  await flush()
  f.finishTreeKill()
  const result = await pending

  assert.equal(result.success, false, 'A deadline-triggered shutdown cannot publish late readiness')
  assert.equal(f.owner.sent.some(([channel]) => channel === 'agent:serverPort'), false)
  child.emit('close', null, 'SIGTERM')
  assert.equal(f.timers.size, 0)
})

test('a process spawn error returns the actual failure and releases server ownership and timers', async () => {
  const f = runtime()
  const pending = f.run('npm run dev')
  const child = f.processes[0]
  child.emit('error', Object.assign(new Error('spawn EACCES: command could not start'), { code: 'EACCES' }))
  const result = await pending

  assert.equal(result.success, false)
  assert.equal(result.exitCode, 1)
  assert.match(result.error, /spawn EACCES/)
  assert.match(result.stderr, /spawn EACCES/)
  assert.equal(f.servers.size, 0)
  assert.equal(f.timers.size, 0)
  assert.equal(f.owner.listenerCount('destroyed'), 0)
  child.emit('close', -1)
})

test('a normal command cannot report success from a zero exit after its timeout has already started shutdown', async () => {
  const f = runtime()
  const pending = f.run('node slow-build.js')
  const child = f.processes[0]
  f.advance(60000)
  assert.ok(f.launches.some(item => item.command === 'taskkill'))
  child.emit('close', 0)
  f.finishTreeKill()
  const result = await pending

  assert.equal(result.success, false, 'Once the command has timed out, a later zero close cannot change that outcome')
  assert.equal(f.timers.size, 0)
})

test('server readiness ignores invalid ports and recognizes a valid URL split across colored output chunks', async () => {
  const f = runtime()
  const pending = f.run('npm run dev')
  const child = f.processes[0]
  child.stdout.emit('data', Buffer.from('http://localhost:0\nhttp://localhost:65536\n'))
  assert.equal(f.sockets.length, 0)
  child.stderr.emit('data', Buffer.from('\u001b[36mLocal: http://127.0.0.'))
  child.stderr.emit('data', Buffer.from('1:5234/\u001b[0m\n'))
  assert.equal(f.sockets.at(-1)?.options.port, 5234)
  f.sockets.at(-1).emit('connect')
  const result = await pending

  assert.equal(result.success, true)
  assert.equal(result.port, 5234)
  child.emit('close', 0)
})

test('a real local Node server is reported ready only after its listening socket accepts a connection', { timeout: 15000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nvcode-agent-command-test-'))
  fs.writeFileSync(path.join(directory, 'server.js'), `const net = require('node:net'); const server = net.createServer(socket => socket.end()); server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port));`)
  const f = runtime({ real: true, platform: process.platform, cwd: directory })
  t.after(async () => {
    await f.stop()
    for (const child of f.processes) {
      if (child.exitCode === null && child.signalCode === null) {
        await Promise.race([new Promise(resolve => child.once('close', resolve)), new Promise(resolve => setTimeout(resolve, 1200))])
      }
    }
    const cleanupDirectory = path.resolve(directory)
    if (path.dirname(cleanupDirectory) !== path.resolve(os.tmpdir()) || !path.basename(cleanupDirectory).startsWith('nvcode-agent-command-test-')) {
      throw new Error('Refusing to remove a directory outside the command test temporary fixture.')
    }
    // Windows can release a child's working-directory handle just after close.
    await fs.promises.rm(cleanupDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const result = await f.run('node server.js')
  assert.equal(result.success, true, result.stderr)
  assert.equal(result.isServer, true)
  assert.ok(Number.isInteger(result.port) && result.port > 0 && result.port <= 65535)
  assert.equal(f.servers.has('request-1'), true)
  await new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: result.port }, () => { socket.destroy(); resolve() })
    socket.once('error', reject)
  })
})
