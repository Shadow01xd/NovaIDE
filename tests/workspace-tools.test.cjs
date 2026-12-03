const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createWorkspaceGuard } = require('../src/main/security/workspace-guard')
const { createWorkspaceTools } = require('../src/main/tools/workspace-tools.cjs')

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nvcode-workspace-tools-'))
  const root = path.join(base, 'project'), outside = path.join(base, 'project-copy')
  fs.mkdirSync(root)
  fs.mkdirSync(outside)
  const guard = createWorkspaceGuard()
  guard.setWorkspaceRoot(root)
  const tools = createWorkspaceTools({ guard })
  t.after(() => {
    const absolute = path.resolve(base)
    assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()))
    assert.ok(path.basename(absolute).startsWith('nvcode-workspace-tools-'))
    fs.rmSync(absolute, { recursive: true, force: true })
  })
  const put = (relative, content = relative) => {
    const target = path.join(root, relative)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
    return target
  }
  return { root, outside, guard, tools, put }
}

test('move validation checks collisions before saving editor buffers or creating destination folders', t => {
  const app = fixture(t)
  const source = app.put('source.txt', 'source')
  const target = app.put('target.txt', 'target')
  assert.equal(app.tools.moveFile(source, target, { validateOnly: true }).code, 'EEXIST')
  const fresh = path.join(app.root, 'new-parent/destination.txt')
  assert.equal(app.tools.moveFile(source, fresh, { validateOnly: true }).success, true)
  assert.equal(fs.existsSync(path.dirname(fresh)), false)
  assert.equal(fs.readFileSync(source, 'utf8'), 'source')
  assert.equal(fs.readFileSync(target, 'utf8'), 'target')
})

test('a model cannot insert a whole HTML document into an existing title or body fragment', t => {
  const app = fixture(t)
  const empty = '<html><head><title></title></head><body><p></p></body></html>'
  const document = '<html><head><title>GPU</title><style>body{color:blue}</style></head><body><img src="gpu.jpg"></body></html>'
  const original = empty + document
  const file = app.put('index.html', original)
  const bad = app.tools.searchReplace(file, '<title></title>', document.slice(document.indexOf('<title>')))
  assert.equal(bad.success, false)
  assert.equal(bad.code, 'INVALID_HTML_STRUCTURE')
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  assert.equal(app.tools.writeFile(file, original + document).success, false)
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  assert.equal(app.tools.writeFile(file, document).success, true) // Repairs the prior duplicate.
  assert.equal(app.tools.searchReplace(file, 'color:blue', 'color:green').success, true)
  assert.equal(app.tools.writeFile(file, document + '<script>const template = `<body>sample</body>`;</script>').success, true)
  assert.equal(app.tools.createFile('new.html', document + document).success, false)
  assert.equal(fs.existsSync(path.join(app.root, 'new.html')), false)
})

test('relative and mixed-separator paths resolve from the selected project rather than Electron cwd', t => {
  const app = fixture(t)
  const file = app.put('src/components/Card.vue', '<template>Existing project</template>')
  for (const input of ['src/components/Card.vue', 'src\\components/Card.vue', './src/components/../components/Card.vue', file]) {
    assert.equal(app.guard.resolvePath(input), fs.realpathSync.native(file))
    assert.equal(app.tools.readFile(input).content, '<template>Existing project</template>')
  }
  assert.equal(app.guard.isWorkspaceRoot('.'), true)
  assert.equal(app.guard.checkPaths(['src/components/new.txt'], { write: true }), null)
  assert.equal(app.tools.writeFile('src/components/new.txt', 'nested').success, true)
  assert.equal(fs.readFileSync(path.join(app.root, 'src/components/new.txt'), 'utf8'), 'nested')
})

test('traversal, sibling-prefix paths, invalid Windows namespaces and alternate streams stay blocked', t => {
  const app = fixture(t)
  fs.writeFileSync(path.join(app.outside, 'outside.txt'), 'outside')
  for (const input of ['../project-copy/outside.txt', path.join(app.outside, 'outside.txt'), 'C:relative.txt', '\\\\?\\C:\\outside.txt', 'src/file.txt:payload', '\0']) {
    assert.equal(app.guard.isInsideWorkspace(input), false, input)
    assert.equal(app.tools.readFile(input).success, false, input)
    assert.equal(app.tools.writeFile(input, 'bad').success, false, input)
  }
  assert.equal(fs.readFileSync(path.join(app.outside, 'outside.txt'), 'utf8'), 'outside')
})

test('opening no project or a non-directory produces an explicit error without replacing the existing root', t => {
  const app = fixture(t)
  const file = app.put('file.txt', 'existing')
  assert.throws(() => app.guard.setWorkspaceRoot(file), /directorio/)
  assert.equal(app.guard.getWorkspaceRoot(), fs.realpathSync.native(app.root))
  app.guard.setWorkspaceRoot(null)
  assert.match(app.guard.checkPaths(['file.txt']), /ninguna carpeta/)
  assert.equal(app.tools.readFile('file.txt').success, false)
  assert.equal(app.tools.writeFile('file.txt', 'bad').success, false)
})

test('project discovery and search include existing nested hidden directories and arbitrary text extensions', t => {
  const app = fixture(t)
  const files = ['.settings/docs/notes', '.github/workflows/build.yaml', '.env.local', 'docs/guide.adoc', 'src/App.vue', 'Makefile', 'dist/schema.graphql', 'node_modules/local/readme']
  files.forEach(file => app.put(file, 'find-existing-content'))
  const root = app.tools.listFiles('.')
  assert.equal(root.success, true)
  assert.ok(root.files.some(file => file.name === '.settings' && file.isDirectory))
  assert.ok(root.files.some(file => file.name === '.env.local'))
  const tree = app.tools.getProjectStructure('.', 8)
  const flatten = nodes => nodes.flatMap(node => [node.path, ...flatten(node.children || [])])
  const listed = flatten(tree.tree)
  files.filter(file => !file.startsWith('node_modules/')).forEach(file => assert.ok(listed.includes(path.join(app.root, file)), file))
  const dependency = tree.tree.find(entry => entry.name === 'node_modules')
  assert.equal(dependency.expanded, false)
  assert.equal(dependency.omissionReason, 'dependency-summary')
  assert.equal(tree.truncated, true)
  const search = app.tools.searchInFiles('find-existing-content', '.')
  assert.equal(search.success, true)
  assert.equal(search.results.length, files.length)
  assert.equal(search.truncated, false)
  files.forEach(file => assert.ok(search.results.some(match => match.path === path.join(app.root, file)), file))
})

test('reading existing files reports missing, directory, binary and invalid ranges distinctly', t => {
  const app = fixture(t)
  app.put('readme.md', 'first\nsecond\nthird')
  app.put('image.png', Buffer.from([0x89, 0x50, 0, 0x47]))
  app.put('legacy.dat', Buffer.from([0xff, 0xfe]))
  assert.equal(app.tools.readFile('missing.txt').code, 'ENOENT')
  assert.equal(app.tools.readFile('.').code, 'NOT_A_FILE')
  assert.equal(app.tools.readFile('image.png').code, 'BINARY_FILE')
  assert.equal(app.tools.readFile('legacy.dat').code, 'BINARY_FILE')
  assert.equal(app.tools.readFile('readme.md', { startLine: 0 }).code, 'INVALID_RANGE')
  assert.deepEqual(app.tools.readFile('readme.md', { startLine: 2, endLine: 3 }).range, { startLine: 2, endLine: 3 })
  assert.equal(app.tools.readFile('readme.md', { startLine: 2, endLine: 3 }).content, 'second\nthird')
})

test('read-modify-write and exact search replacement preserve existing project content; create cannot clobber it', t => {
  const app = fixture(t)
  app.put('src/current.js', 'const keep = true\nconst version = 1\n')
  const original = app.tools.readFile('src/current.js')
  assert.equal(app.tools.createFile('src/current.js', 'destroy existing').code, 'EEXIST')
  assert.equal(app.tools.readFile('src/current.js').content, original.content)
  assert.equal(app.tools.searchReplace('src/current.js', 'version = 1', 'version = 2').success, true)
  assert.equal(app.tools.readFile('src/current.js').content, 'const keep = true\nconst version = 2\n')
  assert.equal(app.tools.searchReplace('src/current.js', '', 'bad').code, 'INVALID_SEARCH')
  assert.equal(app.tools.searchReplace('src/current.js', 'not in file', 'bad').code, 'TEXT_NOT_FOUND')
  assert.equal(app.tools.writeFile('src/current.js', original.content).success, true)
  assert.equal(app.tools.readFile('src/current.js').content, original.content)
})

test('diff patches existing files through canonical project paths without rebuilding unrelated content', t => {
  const app = fixture(t)
  app.put('docs/guide.txt', 'intro\nold\nfooter\n')
  const diff = '--- guide.txt\n+++ guide.txt\n@@ -1,3 +1,3 @@\n intro\n-old\n+new\n footer\n'
  assert.equal(app.tools.applyDiff('docs/guide.txt', diff).success, true)
  assert.equal(app.tools.readFile('docs/guide.txt').content, 'intro\nnew\nfooter\n')
  assert.equal(app.tools.applyDiff('../outside.txt', diff).success, false)
})

test('root deletion and git metadata mutations stay blocked through every destructive file operation', t => {
  const app = fixture(t)
  app.put('.git/config', 'protected')
  app.put('nested/.git/hooks/pre-commit', 'protected')
  assert.equal(app.tools.readFile('.git/config').success, true)
  for (const input of ['.', app.root]) {
    assert.equal(app.tools.deleteFile(input).code, 'WORKSPACE_ROOT')
    assert.equal(app.tools.deleteDirectory(input).code, 'WORKSPACE_ROOT')
    assert.equal(app.tools.moveFile(input, 'moved').code, 'WORKSPACE_ROOT')
  }
  assert.equal(app.tools.writeFile('.git/config', 'bad').success, false)
  assert.equal(app.tools.deleteFile('.git').success, false)
  assert.equal(app.tools.deleteDirectory('nested').success, false)
  assert.equal(app.tools.moveFile('nested', 'moved').success, false)
  if (process.platform === 'win32') {
    assert.equal(app.tools.writeFile('.GIT/config', 'bad').success, false)
    assert.equal(app.tools.writeFile('.git./config', 'bad').success, false)
  }
  assert.equal(fs.readFileSync(path.join(app.root, '.git/config'), 'utf8'), 'protected')
})

test('safe file creation, moves and deletion work in nested and hidden project directories', t => {
  const app = fixture(t)
  assert.equal(app.tools.createDir('.notes/nested').success, true)
  assert.equal(app.tools.createFile('.notes/nested/a.txt', 'created').success, true)
  assert.equal(app.tools.moveFile('.notes/nested/a.txt', 'docs/moved.txt').success, true)
  assert.equal(app.tools.readFile('docs/moved.txt').content, 'created')
  assert.equal(app.tools.readFile('.notes/nested/a.txt').code, 'ENOENT')
  assert.equal(app.tools.deleteFile('docs/moved.txt').success, true)
  assert.equal(app.tools.deleteDirectory('.notes').success, true)
  assert.equal(fs.existsSync(path.join(app.root, '.notes')), false)
})

test('external junctions cannot leak reads or writes during direct, search, tree or recursive discovery', t => {
  const app = fixture(t)
  fs.writeFileSync(path.join(app.outside, 'secret.txt'), 'external-secret')
  const link = path.join(app.root, 'external-link')
  try { fs.symlinkSync(app.outside, link, process.platform === 'win32' ? 'junction' : 'dir') }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) return t.skip('Symlink creation is unavailable'); throw error }
  assert.equal(app.tools.readFile('external-link/secret.txt').success, false)
  assert.equal(app.tools.writeFile('external-link/new.txt', 'bad').success, false)
  const listing = app.tools.listFiles('.')
  assert.equal(listing.files.find(entry => entry.name === 'external-link').blocked, true)
  const search = app.tools.searchInFiles('external-secret', '.')
  assert.equal(search.results.length, 0)
  assert.ok(search.skipped.some(entry => entry.path === link))
  const snapshot = app.tools.readDirRecursive('.')
  assert.ok(snapshot.entries.some(entry => entry.path === link && entry.skipped && entry.content === null))
  assert.equal(snapshot.entries.some(entry => entry.content === 'external-secret'), false)
  assert.equal(fs.existsSync(path.join(app.outside, 'new.txt')), false)
})

test('internal junctions resolve correctly and recursive discovery terminates without changing their targets', t => {
  const app = fixture(t)
  app.put('actual/readme.txt', 'internal-content')
  const link = path.join(app.root, 'alias')
  try { fs.symlinkSync(path.join(app.root, 'actual'), link, process.platform === 'win32' ? 'junction' : 'dir') }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) return t.skip('Symlink creation is unavailable'); throw error }
  fs.symlinkSync(app.root, path.join(app.root, 'actual/loop'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(app.tools.readFile('alias/readme.txt').content, 'internal-content')
  assert.equal(app.tools.searchReplace('alias/readme.txt', 'internal-content', 'updated-content').success, true)
  assert.equal(app.tools.readFile('actual/readme.txt').content, 'updated-content')
  assert.equal(app.tools.searchInFiles('updated-content', '.').results.length, 1)
  assert.equal(app.tools.getProjectStructure('.', 20).success, true)
  assert.equal(app.tools.deleteFile('alias').success, true)
  assert.equal(app.tools.readFile('actual/readme.txt').content, 'updated-content')
})

test('recursive snapshots include hidden and build text while identifying binary files explicitly', t => {
  const app = fixture(t)
  app.put('.config/file.txt', 'hidden-original')
  app.put('build/result.txt', 'build-original')
  app.put('docs/image.bin', Buffer.from([0, 1, 2, 3]))
  const snapshot = app.tools.readDirRecursive('.')
  assert.equal(snapshot.success, true)
  assert.ok(snapshot.entries.some(entry => entry.path.endsWith('file.txt') && entry.content === 'hidden-original'))
  assert.ok(snapshot.entries.some(entry => entry.path.endsWith('result.txt') && entry.content === 'build-original'))
  assert.ok(snapshot.entries.some(entry => entry.path.endsWith('image.bin') && entry.content === null && entry.skipped && entry.code === 'BINARY_FILE'))
})

test('automatic project summaries retain dependency folder nodes without traversing their contents', t => {
  const app = fixture(t)
  app.put('src/current.js', 'existing source')
  app.put('.github/workflows/test.yaml', 'workflow')
  for (const dependency of ['node_modules', '.git', '.venv', 'venv']) {
    app.put(`${dependency}/deep/package/file.txt`, 'dependency content')
  }
  const summary = app.tools.getProjectStructure('.', 8)
  assert.equal(summary.success, true)
  assert.equal(summary.truncated, true)
  for (const dependency of ['node_modules', '.git', '.venv', 'venv']) {
    const entry = summary.tree.find(node => node.name === dependency)
    assert.ok(entry, 'The directory remains discoverable even when its summary is collapsed')
    assert.equal(entry.expanded, false)
    assert.equal(entry.truncated, true)
    assert.equal(entry.omissionReason, 'dependency-summary')
    assert.deepEqual(entry.children, [])
  }
  assert.ok(summary.tree.find(entry => entry.name === '.github').children[0].children.some(entry => entry.name === 'test.yaml'))
  assert.ok(summary.omittedDirectories.some(entry => entry.path === path.join(app.root, 'node_modules')))
  const listing = app.tools.listFiles('node_modules/deep/package')
  assert.equal(listing.files[0].name, 'file.txt')
  const explicit = app.tools.getProjectStructure('node_modules', 8)
  assert.equal(explicit.truncated, false)
  assert.equal(explicit.tree[0].children[0].children[0].name, 'file.txt')
})

test('tree summaries enforce their global entry budget and clearly distinguish omitted content from an empty directory', t => {
  const app = fixture(t)
  for (let index = 0; index < 15; index++) app.put(`folder-${index}/file-${index}.txt`, String(index))
  const summary = app.tools.getProjectStructure('.', 8, { maxEntries: 5 })
  const count = nodes => nodes.reduce((sum, node) => sum + 1 + count(node.children || []), 0)
  assert.equal(summary.success, true)
  assert.equal(summary.truncated, true)
  assert.equal(summary.maxEntries, 5)
  assert.equal(summary.entriesListed, 5)
  assert.equal(count(summary.tree), 5)
  assert.equal(app.tools.listFiles('.').files.length, 15)
  const full = app.tools.getProjectStructure('.', { maxDepth: 8, maxEntries: 100 })
  assert.equal(full.truncated, false)
  assert.equal(count(full.tree), 30)
})

test('a depth-limited tree reports non-expanded directories rather than implying their files are absent', t => {
  const app = fixture(t)
  app.put('nested/deeper/file.txt', 'existing')
  const summary = app.tools.getProjectStructure('.', 0)
  assert.equal(summary.truncated, true)
  assert.equal(summary.tree[0].expanded, false)
  assert.equal(summary.tree[0].omissionReason, 'depth-limit')
  assert.equal(app.tools.readFile('nested/deeper/file.txt').content, 'existing')
})

test('search budgets bound examined files and return explicit partial-result metadata', t => {
  const app = fixture(t)
  for (let index = 0; index < 12; index++) app.put(`file-${index}.custom`, 'needle ' + index)
  const partial = app.tools.searchInFiles('needle', '.', { maxFiles: 3 })
  assert.equal(partial.success, true)
  assert.equal(partial.truncated, true)
  assert.equal(partial.searchedFiles, 3)
  assert.equal(partial.maxFiles, 3)
  assert.equal(partial.results.length, 3)
  const full = app.tools.searchInFiles('needle', '.', { maxFiles: 20 })
  assert.equal(full.truncated, false)
  assert.equal(full.results.length, 12)
  const matchLimited = app.tools.searchInFiles('needle', '.', { maxResults: 2 })
  assert.equal(matchLimited.truncated, true)
  assert.equal(matchLimited.results.length, 2)
})

test('search skips oversized and binary content clearly while retaining ordinary hidden and dependency text access', t => {
  const app = fixture(t)
  app.put('large.txt', 'needle '.repeat(20))
  app.put('image.bin', Buffer.from([0, 1, 2, 3]))
  app.put('node_modules/local/custom', 'needle')
  app.put('.hidden/config', 'needle')
  const found = app.tools.searchInFiles('needle', '.', { maxFileBytes: 30 })
  assert.equal(found.success, true)
  assert.equal(found.truncated, true)
  assert.equal(found.results.length, 2)
  assert.ok(found.skipped.some(entry => entry.path.endsWith('large.txt') && entry.code === 'FILE_TOO_LARGE'))
  assert.ok(found.skipped.some(entry => entry.path.endsWith('image.bin') && entry.code === 'BINARY_FILE'))
  assert.ok(found.results.some(entry => entry.path.includes('node_modules')))
  assert.equal(app.tools.readFile('large.txt').content, 'needle '.repeat(20))
})
