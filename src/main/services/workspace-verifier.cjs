'use strict'

const fs = require('node:fs')
const path = require('node:path')
const childProcess = require('node:child_process')

const CHECK_SCRIPTS = [
  { kind: 'typecheck', names: ['typecheck', 'type-check', 'check:types'], label: 'Comprobar tipos' },
  { kind: 'test', names: ['test:ci', 'test', 'test:unit'], label: 'Ejecutar pruebas' },
  { kind: 'build', names: ['build'], label: 'Compilar proyecto' },
]
const DOCUMENT = /\.(?:md|txt|rst|adoc|csv|log)$/i
const WATCH = /(?:^|[\s;&|])(?:nodemon|serve|http-server)(?:\s|$)|\b(?:vite|next|nuxt|astro)\s+(?:dev|preview|start)\b|\bwebpack\s+serve\b|(?:^|\s)--watch(?:All)?(?:\s|$|=(?!false\b|0\b))|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|watch)(?:\s|$)/i

function createWorkspaceVerifier({ guard, spawn = childProcess.spawn, env = process.env, platform = process.platform, nodeExecutable = process.execPath } = {}) {
  if (!guard?.resolvePath || !guard?.getWorkspaceRoot) throw new Error('El verificador necesita el proyecto abierto.')

  const exists = value => { try { return fs.statSync(value).isDirectory() } catch { return false } }
  function findExecutable(name) {
    const extensions = platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : ['']
    for (const directory of String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean)) {
      for (const extension of extensions) {
        const candidate = path.join(directory, name + extension)
        try { if (fs.statSync(candidate).isFile()) return candidate } catch {}
      }
    }
    return null
  }
  function scriptLaunch(manager, name, executable) {
    if (platform !== 'win32') return { file: manager, args: ['run', name] }
    // Running npm's own JS entry directly avoids an otherwise unnecessary
    // command-shell parent during cancellation and supports packaged Electron.
    if (manager === 'npm' && executable) {
      const npmCli = path.join(path.dirname(executable), 'node_modules', 'npm', 'bin', 'npm-cli.js')
      const installedNode = path.join(path.dirname(executable), 'node.exe')
      if (fs.existsSync(npmCli) && fs.existsSync(installedNode)) return { file: installedNode, args: [npmCli, 'run', name] }
      if (fs.existsSync(npmCli)) return { file: nodeExecutable, args: ['-e', "delete process.env.ELECTRON_RUN_AS_NODE; require(process.argv[1]);", npmCli, 'run', name], runAsNode: true }
    }
    return { file: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', manager + ' run ' + name] }
  }
  function snapshotExclusions(changed, workspace) {
    const exclusions = ['.git', 'node_modules', '.venv', 'venv']
    const filename = guard.resolvePath('.gitignore')
    if (!fs.existsSync(filename)) return exclusions
    const rules = fs.readFileSync(filename, 'utf8').split(/\r?\n/).map(rule => rule.trim()).filter(rule => rule && !rule.startsWith('#'))
    for (const directory of ['dist', 'dist-app', 'coverage', '.next', '.nuxt', '.cache']) {
      const positive = new RegExp('^/?' + directory.replace(/\./g, '\\.') + '/$')
      const negative = new RegExp('^!/?(?:' + directory.replace(/\./g, '\\.') + '(?:/|$)|[*])')
      if (!rules.some(rule => positive.test(rule)) || rules.some(rule => negative.test(rule))) continue
      const root = path.join(workspace, directory)
      if (changed.some(file => { const relative = path.relative(root, file); return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) })) continue
      exclusions.push(directory)
    }
    return exclusions
  }
  function managerFor(workspace, manifest) {
    const declared = /^(npm|pnpm|yarn|bun)(?:@|$)/.exec(manifest.packageManager || '')?.[1]
    if (declared) return declared
    for (const [filename, manager] of [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun']]) {
      if (fs.existsSync(guard.resolvePath(filename))) return manager
    }
    return 'npm'
  }
  function watcher(command, scripts, seen = new Set()) {
    if (WATCH.test(command) || /\b(?:npm|pnpm|yarn|bun)\s+(?:install|add|update|upgrade)\b/i.test(command)) return true
    for (const match of command.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+run\s+([\w:-]+)/g)) {
      if (!seen.has(match[1]) && typeof scripts[match[1]] === 'string') {
        seen.add(match[1])
        if (watcher(scripts[match[1]], scripts, seen)) return true
      }
    }
    return false
  }
  function plan({ changedPaths = [] } = {}) {
    const workspace = guard.resolvePath('.')
    if (!fs.statSync(workspace).isDirectory()) throw new Error('El proyecto abierto no es una carpeta.')
    if (!Array.isArray(changedPaths) || changedPaths.length > 1000 || changedPaths.some(value => typeof value !== 'string')) throw new Error('Las rutas modificadas no son válidas.')
    const changed = [...new Set(changedPaths.map(value => guard.resolvePath(value)))]
    const excludedSnapshots = snapshotExclusions(changed, workspace)
    const unavailableReasons = [], checks = []
    if (changed.length && changed.every(value => DOCUMENT.test(value))) {
      unavailableReasons.push('Los cambios son de documentación; no se detectó una comprobación automática apropiada.')
      return { workspace, checks, unavailableReasons, snapshotExclusions: excludedSnapshots }
    }
    let manifest = null
    const manifestPath = guard.resolvePath('package.json')
    if (fs.existsSync(manifestPath)) {
      try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) }
      catch (error) { throw new Error('No se pudo interpretar package.json para verificar el proyecto: ' + error.message) }
    }
    if (manifest && (typeof manifest !== 'object' || Array.isArray(manifest))) throw new Error('package.json no contiene un objeto válido.')
    const scripts = manifest?.scripts && typeof manifest.scripts === 'object' ? manifest.scripts : {}
    const selected = CHECK_SCRIPTS.map(group => ({ ...group, name: group.names.find(name => typeof scripts[name] === 'string' && scripts[name].trim()) })).filter(group => group.name)
    if (!selected.length && typeof scripts.lint === 'string' && scripts.lint.trim()) selected.push({ name: 'lint', kind: 'lint', label: 'Revisar código' })
    if (selected.length) {
      const manager = managerFor(workspace, manifest)
      const managerExecutable = findExecutable(manager)
      const managerAvailable = Boolean(managerExecutable)
      const declaredDependencies = ['dependencies', 'devDependencies', 'optionalDependencies'].some(key => manifest[key] && Object.keys(manifest[key]).length)
      const missingDependencies = declaredDependencies && !exists(guard.resolvePath('node_modules'))
      for (const { name, kind, label } of selected) {
        let reason = null
        if (!managerAvailable) reason = 'El gestor ' + manager + ' no está disponible. No se instalaron paquetes.'
        else if (missingDependencies) reason = 'Faltan las dependencias del proyecto (node_modules). No se instalaron paquetes.'
        else if (watcher(scripts[name], scripts)) reason = 'El script requiere modo continuo, un servidor o una instalación; no es una comprobación finita.'
        else if (/^\s*echo\s+["']?Error: no test specified["']?\s*&&\s*exit\s+1\s*$/i.test(scripts[name])) reason = 'El script de pruebas es el marcador inicial de npm, no una prueba implementada.'
        const command = manager + ' run ' + name
        checks.push({ id: 'script:' + name, kind, label, command, cwd: workspace, status: reason ? 'unavailable' : 'available', ...(reason ? { reason } : {}),
          launch: scriptLaunch(manager, name, managerExecutable) })
      }
    }
    // Syntax checks are useful for small Node projects without package scripts;
    // they are labelled as syntax only, never as a successful application run.
    if (!selected.length) {
      for (const file of changed.filter(value => /\.(?:[cm]?js)$/i.test(value)).slice(0, 30)) {
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue
        const relative = path.relative(workspace, file).replace(/\\/g, '/')
        const source = fs.readFileSync(file, 'utf8')
        const browserModule = /\.js$/i.test(file) && manifest?.type !== 'commonjs'
          && /^\s*(?:import\s+(?:[\w*{'"\n\r])|export\s+(?:default|const|let|var|function|class|async|\{|\*))/m.test(source)
        checks.push({ id: 'syntax:' + relative, kind: 'syntax', label: 'Comprobar sintaxis: ' + relative,
          command: 'node ' + (browserModule ? '--input-type=module --check < ' : '--check ') + JSON.stringify(relative), cwd: workspace, status: 'available',
          launch: browserModule ? { file: nodeExecutable, args: ['--input-type=module', '--check'], stdin: source, runAsNode: true } : { file: nodeExecutable, args: ['--check', file], runAsNode: true } })
      }
    }
    if (!checks.length) unavailableReasons.push(manifest
      ? 'El proyecto no define scripts de verificación apropiados ni archivos JavaScript modificados que se puedan comprobar.'
      : 'No se detectó un sistema de verificación para este proyecto.')
    for (const check of checks) if (check.reason) unavailableReasons.push(check.reason)
    return { workspace, checks, unavailableReasons: [...new Set(unavailableReasons)], snapshotExclusions: excludedSnapshots }
  }
  function publicCheck({ launch, ...check }) { return check }
  function inspect(options = {}) {
    const result = plan(options)
    return { ...result, checks: result.checks.map(publicCheck) }
  }

  function execute(check, { signal, timeoutMs, maxOutputBytes, workspace }) {
    return new Promise(resolve => {
      const started = Date.now(), stdout = [], stderr = []
      let proc, timer, workspaceTimer, stopDeadline, settled = false, stopped = false, stopReason = null, retained = 0, outputTruncated = false
      const finish = (status, extra = {}) => {
        if (settled) return
        settled = true
        clearTimeout(timer); clearTimeout(stopDeadline); clearInterval(workspaceTimer)
        signal?.removeEventListener('abort', abort)
        resolve({ ...publicCheck(check), status, exitCode: null, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'),
          durationMs: Date.now() - started, outputTruncated, ...extra })
      }
      const retain = (target, value) => {
        const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value))
        const available = Math.max(0, maxOutputBytes - retained)
        if (available) { target.push(bytes.subarray(0, available)); retained += Math.min(available, bytes.length) }
        if (available < bytes.length) outputTruncated = true
      }
      const stop = reason => {
        if (settled || stopped) return
        stopped = true; stopReason = reason
        if (!Number.isInteger(proc?.pid) || proc.pid <= 0) { finish(reason === 'timeout' ? 'failed' : 'cancelled', { reason }); return }
        stopDeadline = setTimeout(() => finish(reason === 'timeout' ? 'failed' : 'cancelled', { reason, terminationConfirmed: false }), 6000)
        if (platform === 'win32') {
          try {
            const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
            const killDeadline = setTimeout(() => { killer.kill?.(); finish(reason === 'timeout' ? 'failed' : 'cancelled', { reason, terminationConfirmed: false }) }, 5000)
            killer.once('error', error => { clearTimeout(killDeadline); finish(reason === 'timeout' ? 'failed' : 'cancelled', { reason, terminationConfirmed: false, error: error.message }) })
            killer.once('close', code => { clearTimeout(killDeadline); if (!settled && code !== 0) finish(reason === 'timeout' ? 'failed' : 'cancelled', { reason, terminationConfirmed: false }) })
          } catch (error) { finish(reason === 'timeout' ? 'failed' : 'cancelled', { reason, terminationConfirmed: false, error: error.message }) }
        } else {
          try { process.kill(-proc.pid, 'SIGTERM') }
          catch (error) { if (error.code !== 'ESRCH') finish(reason === 'timeout' ? 'failed' : 'cancelled', { reason, terminationConfirmed: false, error: error.message }) }
          const killDeadline = setTimeout(() => {
            if (settled) return
            try { process.kill(-proc.pid, 'SIGKILL') } catch {}
          }, 1000)
          proc.once('close', () => clearTimeout(killDeadline))
        }
      }
      const abort = () => stop('cancelled')
      if (signal?.aborted) { finish('cancelled', { reason: 'cancelled', terminationConfirmed: true }); return }
      try {
        const childEnv = { ...env, CI: '1', FORCE_COLOR: '0', COREPACK_ENABLE_NETWORK: '0', COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' }
        delete childEnv.NODE_TEST_CONTEXT
        delete childEnv.NODE_TEST_REPORTER
        delete childEnv.ELECTRON_RUN_AS_NODE
        if (check.launch.runAsNode) childEnv.ELECTRON_RUN_AS_NODE = '1'
        proc = spawn(check.launch.file, check.launch.args, { cwd: check.cwd, windowsHide: true, detached: platform !== 'win32', stdio: [check.launch.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
          env: childEnv })
      } catch (error) { finish('failed', { error: error.message, reason: 'spawn_error' }); return }
      proc.stdout?.on('data', value => retain(stdout, value))
      proc.stderr?.on('data', value => retain(stderr, value))
      proc.once('error', error => finish('failed', { error: error.message, reason: 'spawn_error' }))
      proc.once('close', (code, exitSignal) => finish(stopped ? stopReason === 'timeout' ? 'failed' : 'cancelled' : code === 0 ? 'passed' : 'failed',
        { exitCode: code, signal: exitSignal || null, ...(stopped ? { reason: stopReason, terminationConfirmed: true } : {}) }))
      if (check.launch.stdin !== undefined) {
        proc.stdin?.on('error', () => {}) // A parse error may close stdin early.
        proc.stdin?.end(check.launch.stdin)
      }
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
      timer = setTimeout(() => stop('timeout'), timeoutMs)
      workspaceTimer = setInterval(() => { if (guard.getWorkspaceRoot() !== workspace) stop('workspace_changed') }, 100)
    })
  }

  async function run({ changedPaths = [], checkIds, signal, timeoutMs = 60000, maxOutputBytes = 2 * 1024 * 1024 } = {}) {
    let prepared
    try { prepared = plan({ changedPaths }) }
    catch (error) { return { success: false, status: 'failed', workspace: guard.getWorkspaceRoot(), checks: [], reason: error.message } }
    const { workspace } = prepared
    if (signal?.aborted) return { success: false, status: 'cancelled', workspace, checks: [], reason: 'cancelled' }
    if (checkIds !== undefined && (!Array.isArray(checkIds) || !checkIds.length || checkIds.some(id => typeof id !== 'string' || !prepared.checks.some(check => check.id === id)))) {
      return { success: false, status: 'failed', workspace, checks: [], reason: 'La selección de comprobaciones no es válida para el proyecto actual.' }
    }
    const selected = checkIds ? prepared.checks.filter(check => checkIds.includes(check.id)) : prepared.checks
    const results = []
    const duration = Number.isFinite(timeoutMs) ? Math.min(120000, Math.max(100, timeoutMs)) : 60000
    const outputLimit = Number.isFinite(maxOutputBytes) ? Math.min(2 * 1024 * 1024, Math.max(1024, maxOutputBytes)) : 2 * 1024 * 1024
    for (const check of selected) {
      if (signal?.aborted || guard.getWorkspaceRoot() !== workspace) return { success: false, status: 'cancelled', workspace, checks: results, reason: 'El proyecto cambió o se canceló la verificación.' }
      if (check.status !== 'available') { results.push({ ...publicCheck(check), exitCode: null, stdout: '', stderr: '', durationMs: 0 }); continue }
      results.push(await execute(check, { signal, workspace, timeoutMs: duration, maxOutputBytes: outputLimit }))
      if (results.at(-1).status === 'cancelled') break
      if (results.at(-1).terminationConfirmed === false) break
    }
    const status = results.some(check => check.status === 'cancelled') ? 'cancelled'
      : results.some(check => check.status === 'failed') ? 'failed'
        : !results.length || results.some(check => check.status === 'unavailable') ? 'unavailable' : 'passed'
    return { success: status === 'passed', status, workspace, checks: results,
      ...(status === 'unavailable' ? { reason: prepared.unavailableReasons.join(' ') || 'No hay comprobaciones disponibles.' } : {}) }
  }
  return { inspect, run }
}

module.exports = { createWorkspaceVerifier }
