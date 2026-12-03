const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const source = fs.readFileSync(path.join(__dirname, '../src/renderer/utils/agent-tool-protocol.js'), 'utf8')
const context = {}
vm.runInNewContext(source.replace(/^export /gm, '') + '\nthis.api = { AGENT_TOOLS, AGENT_EXECUTION_TOOLS, validateToolArguments, isEditRequest, extractDirectFileEdits }', context)
const { AGENT_TOOLS, isEditRequest, extractDirectFileEdits } = context.api

test('execution toolset uses direct file editing and rejects mixed-up native arguments before mutation', () => {
  assert.equal(context.api.AGENT_EXECUTION_TOOLS.some(tool => tool.function.name === 'replace_selection'), false)
  assert.equal(context.api.AGENT_EXECUTION_TOOLS.some(tool => tool.function.name === 'insert_at_cursor'), false)
  assert.throws(() => context.api.validateToolArguments('replace_selection', { path: 'index.html', search: '<title>GPU</title>', replace: '<title>GPU Pro</title>' }), /newText/)
  assert.throws(() => context.api.validateToolArguments('write_file', { path: 'index.html' }), /content/)
  assert.throws(() => context.api.validateToolArguments('write_file', { path: 'index.html', content: null }), /content/)
  assert.throws(() => context.api.validateToolArguments('read_file', { path: 'index.html', start_line: -1 }), /start_line/)
  assert.equal(context.api.validateToolArguments('write_file', { path: 'index.html', content: '' }).content, '')
})
const plain = value => JSON.parse(JSON.stringify(value))
const options = { workspace: 'C:\\Project', currentFile: 'C:\\Project\\index.html', userRequest: 'Modifica directamente el archivo actual con el diseño nuevo.' }
const html = '<!DOCTYPE html>\n<html lang="es">\n<head><title>Actualizado</title></head>\n<body><h1>Página actualizada</h1></body>\n</html>'
const fence = (info, code = html) => '```' + info + '\n' + code + '\n```'

test('native schemas match every supported tool and exact executor argument names', () => {
  const agent = fs.readFileSync(path.join(__dirname, '../src/renderer/components/ai-agent.js'), 'utf8')
  const allowlist = /const allowedTools = \[([\s\S]*?)\];/.exec(agent)[1]
  const names = [...allowlist.matchAll(/"([a-z_]+)"/g)].map(match => match[1])
  assert.deepEqual(new Set(AGENT_TOOLS.map(tool => tool.function.name)), new Set(names))
  assert.equal(AGENT_TOOLS.length, names.length)
  for (const tool of AGENT_TOOLS) {
    assert.equal(tool.type, 'function')
    assert.equal(tool.function.parameters.type, 'object')
    assert.equal(tool.function.parameters.additionalProperties, false)
    for (const key of tool.function.parameters.required) assert.ok(key in tool.function.parameters.properties)
  }
  const selection = AGENT_TOOLS.find(tool => tool.function.name === 'replace_selection')
  assert.deepEqual(plain(selection.function.parameters.required), ['newText'])
  assert.equal(selection.function.parameters.properties.newText.type, 'string')
  const read = AGENT_TOOLS.find(tool => tool.function.name === 'read_file')
  assert.equal(read.function.parameters.properties.start_line.minimum, 1)
  const list = AGENT_TOOLS.find(tool => tool.function.name === 'list_files')
  assert.ok(list.function.parameters.properties.directory)
  assert.equal('path' in list.function.parameters.properties, false)
})

test('edit intent accepts explicit Spanish and English action requests', () => {
  for (const request of [
    'Modifica directamente el HTML de mi archivo.', 'Cambia el color del botón.', 'Corrige este error.',
    'Hazlo directamente en mi proyecto.', 'Actualízalo con estos cambios.', 'Quiero que crees una página.',
    '¿Puedes modificar el archivo actual?', 'Can you update the existing HTML?', 'Please fix this code.',
    'Create src/App.tsx and src/style.css.', 'Apply these changes to the project.',
    'Revisa el archivo y corrige los errores.', 'Analiza esto y refactoriza el código.',
    'Review and fix the active file.', 'Modifica el diseño y no me entregues solo código.',
  ]) assert.equal(isEditRequest(request), true, request)
})

test('explanations, reviews, suggestions, examples, ambiguous questions and explicit non-edit requests never authorize fallback writes', () => {
  for (const request of [
    '', '¿Cómo cambiarías este HTML?', 'Explica cómo modificar el archivo.', 'Review the changes in this file.',
    'What should I change?', 'Show an example of how to create a page.', 'Solo muestra un ejemplo.',
    'No modifiques el proyecto.', 'No quiero que lo modifiques.', "Don't change the HTML.",
    'Do not edit my files.', 'Explain why the build failed.', 'Analiza el código y sugiere cambios.',
    'HTML completo con estilos', 'The word "edit" appears in my source.', 'I wonder how to change this page.',
    'Estoy aprendiendo a editar HTML.', 'El botón dice `create`, ¿qué significa?',
    'Describe una forma de modificar este archivo.', 'Analiza si necesitamos modificar la página.',
  ]) assert.equal(isEditRequest(request), false, request)
})

test('a sole complete HTML response targets the active project HTML file without requiring Insert', () => {
  const edits = plain(extractDirectFileEdits(fence('html'), options))
  assert.deepEqual(edits, [{ tool: 'write_file', params: { path: options.currentFile, content: html + '\n' } }])
  assert.equal(extractDirectFileEdits(fence(''), options).length, 1)
  assert.equal(extractDirectFileEdits(fence('html'), { ...options, currentFile: 'C:\\Project\\src\\App.tsx' }).length, 0)
  assert.equal(extractDirectFileEdits(fence('html'), { ...options, currentFile: null }).length, 0)
})

test('filename fences and quoted metadata support multiple explicit project files and spaces', () => {
  const response = fence('tsx file="src/My Component.tsx"', 'export default function Component() { return <main>Hello</main> }')
    + '\n\n' + fence('"styles/My Theme.css"', 'main { color: blue; }')
  const edits = plain(extractDirectFileEdits(response, options))
  assert.deepEqual(edits.map(edit => edit.params.path), ['src/My Component.tsx', 'styles/My Theme.css'])
  assert.ok(edits[0].params.content.includes('export default function'))
  assert.equal(extractDirectFileEdits(fence('src/App.tsx', 'export const App = () => <main/>'), options).length, 1)
  assert.equal(extractDirectFileEdits(fence("css filename='styles/My Theme.css'", 'main { color: blue; }'), options).length, 1)
  assert.equal(extractDirectFileEdits(fence('src/My Component.tsx', 'export const value = 1'), options).length, 0)
})

test('first-line filename comments are recognized without guessing paths from prose', () => {
  const response = fence('javascript', '// file: "src/My Module.js"\nexport const value = 1;')
  const edits = plain(extractDirectFileEdits(response, options))
  assert.equal(edits[0].params.path, 'src/My Module.js')
  assert.equal(edits[0].params.content, 'export const value = 1;\n')
  assert.equal(extractDirectFileEdits(fence('html', '<!-- file: index.html -->\n' + html), options)[0].params.path, 'index.html')
  assert.equal(extractDirectFileEdits(fence('python', '# path: src/main.py\nprint("hello")'), options)[0].params.path, 'src/main.py')
  const unnamed = 'Put this in src/App.tsx:\n' + fence('tsx', 'export const App = () => <main/>')
  assert.equal(extractDirectFileEdits(unnamed, options).length, 0)
  assert.equal(extractDirectFileEdits(fence('tsx', '// src/App.tsx\nexport const App = () => <main/>'), options).length, 1)
})

test('HTML fragments and incomplete full-file placeholders cannot overwrite an existing file', () => {
  for (const snippet of [
    '<h1>Only a snippet</h1>', '<body><h1>No html document</h1></body>',
    '<!DOCTYPE html><html><body>Unclosed', '<!DOCTYPE html><html><head></head></html>',
    '<html><body>\n...\n</body></html>', '<html><body><!-- ... -->\n</body></html>',
  ]) assert.equal(extractDirectFileEdits(fence('html', snippet), options).length, 0, snippet)
  assert.equal(extractDirectFileEdits(fence('src/App.tsx', '// rest of the code unchanged\nexport const x = 1'), options).length, 0)
  assert.equal(extractDirectFileEdits(fence('src/App.tsx', 'export const x = "..."'), options).length, 1)
})

test('ambiguous unlabelled multi-block output and duplicate or conflicting paths produce no automatic writes', () => {
  assert.equal(extractDirectFileEdits(fence('html') + '\n' + fence('css', 'body { color: blue; }'), options).length, 0)
  assert.equal(extractDirectFileEdits(fence('index.html') + '\n' + fence('index.html'), options).length, 0)
  assert.equal(extractDirectFileEdits(fence('index.html') + '\n' + fence('"C:\\Project\\index.html"'), options).length, 0)
  assert.equal(extractDirectFileEdits(fence('src/one.js', '// file: src/two.js\nexport const value = 1'), options).length, 0)
  assert.equal(extractDirectFileEdits('```html\n' + html, options).length, 0)
})

test('fallback paths stay inside the selected project and absolute labels must identify the exact active file', () => {
  for (const filename of ['../outside.html', 'src/../../outside.html', '/tmp/outside.html', 'C:\\Other\\page.html', '.git/hooks/start.js', 'src/file.js:payload', 'src/CON.js']) {
    assert.equal(extractDirectFileEdits(fence('file="' + filename + '"'), options).length, 0, filename)
  }
  assert.equal(extractDirectFileEdits(fence('"C:\\Project\\other.html"'), options).length, 0)
  assert.equal(extractDirectFileEdits(fence('"C:\\Project\\index.html"'), options).length, 1)
  assert.equal(extractDirectFileEdits(fence('html'), { ...options, currentFile: 'C:\\Other\\index.html' }).length, 0)
  assert.equal(extractDirectFileEdits(fence('index.html'), { ...options, workspace: null }).length, 0)
})

test('native JSON tool calls and non-edit intent are never reinterpreted as file contents', () => {
  const nativeCall = '{"tool":"write_file","params":{"path":"index.html","content":"native"}}'
  assert.equal(extractDirectFileEdits(fence('json', nativeCall), options).length, 0)
  assert.equal(extractDirectFileEdits(fence('file=tools.json', nativeCall), options).length, 0)
  assert.equal(extractDirectFileEdits(fence('html'), { ...options, userRequest: 'Explica este ejemplo de HTML.' }).length, 0)
  assert.equal(extractDirectFileEdits(fence('file=package.json', '{"name":"project"}'), options).length, 1)
  assert.equal(extractDirectFileEdits(fence('file=package.json', '{broken'), options).length, 0)
})

test('fallback supports a POSIX project and preserves the full generated text inside a closed fence', () => {
  const response = 'Updated the actual file:\n~~~html path="pages/My Page.html"\n' + html + '\n~~~\nExplanation after the file.'
  const edits = plain(extractDirectFileEdits(response, { workspace: '/work/project', currentFile: '/work/project/index.html', userRequest: 'Update the page directly.' }))
  assert.equal(edits[0].params.path, 'pages/My Page.html')
  assert.equal(edits[0].params.content, html + '\n')
  assert.equal(extractDirectFileEdits(fence('html'), { workspace: '/work/project', currentFile: '/work/project-copy/index.html', userRequest: 'Fix the HTML.' }).length, 0)
})

test('complete HTML may legally omit the final html end tag, including the captured Qwen shape', () => {
  const optionalHtmlEnd = html.replace(/\n<\/html>$/, '')
  const edits = plain(extractDirectFileEdits(fence('html', optionalHtmlEnd), options))
  assert.equal(edits[0].tool, 'write_file')
  assert.equal(edits[0].params.content, optionalHtmlEnd + '\n')
  assert.equal(extractDirectFileEdits(fence('html', optionalHtmlEnd.replace(/<\/body>$/, '')), options).length, 0)
})

test('a complete raw document or a doctype glued to a recognized HTML fence can be saved without guessing snippets', () => {
  const raw = plain(extractDirectFileEdits(' \n' + html + '\n ', options))
  assert.equal(raw[0].params.path, options.currentFile)
  assert.equal(raw[0].params.content, html + '\n')
  assert.equal(extractDirectFileEdits('```html' + html + '\n```', options).length, 1)
  assert.equal(extractDirectFileEdits('Here is the HTML:\n' + html, options).length, 0)
  assert.equal(extractDirectFileEdits(html + '\nCopy the code into your file.', options).length, 0)
  assert.equal(extractDirectFileEdits('```html' + html, options).length, 0)
})

const simplePatch = filename => '--- a/' + filename + '\n+++ b/' + filename + '\n@@ -1,3 +1,3 @@\n before\n-old\n+new\n after\n'

test('fenced unified diffs with Windows absolute paths and spaces become tracked apply_diff calls', () => {
  const local = { workspace: 'C:\\Users\\kenne\\Downloads\\prueba ia', currentFile: 'C:\\Users\\kenne\\Downloads\\prueba ia\\index.html', userRequest: 'Mejora el diseño y mete img de las GPU.' }
  for (const language of ['diff', 'patch', 'code', '']) {
    const edits = plain(extractDirectFileEdits(fence(language, simplePatch(local.currentFile)), local))
    assert.equal(edits.length, 1, language)
    assert.equal(edits[0].tool, 'apply_diff')
    assert.equal(edits[0].params.path, local.currentFile)
    assert.equal(edits[0].params.diff, simplePatch('index.html'))
  }
  const quotes = simplePatch('index.html').replace('a/index.html', '"a/index.html"').replace('b/index.html', '"b/index.html"')
  assert.equal(extractDirectFileEdits(fence('diff', quotes), local).length, 1)
})

test('raw and multi-file unified diffs preserve complete hunks and exact explicit project targets', () => {
  const patch = simplePatch('src/main.js')
  const edits = plain(extractDirectFileEdits(patch, options))
  assert.deepEqual(edits, [{ tool: 'apply_diff', params: { path: 'src/main.js', diff: patch } }])
  const multi = 'diff --git a/src/main.js b/src/main.js\nindex abcd123..ef01234 100644\n' + patch + simplePatch('styles/My Theme.css')
  const combined = plain(extractDirectFileEdits(fence('diff', multi), options))
  assert.deepEqual(combined.map(edit => edit.params.path), ['src/main.js', 'styles/My Theme.css'])
  const multiHunks = patch + '@@ -10 +10 @@\n-original\n+updated\n'
  assert.equal(extractDirectFileEdits(fence('diff', multiHunks), options)[0].params.diff, multiHunks)
  const finalBlankContext = '--- a/index.html\n+++ b/index.html\n@@ -1,2 +1,2 @@\n-old\n+new\n \n'
  assert.equal(extractDirectFileEdits(finalBlankContext, options)[0].params.diff, finalBlankContext)
})

test('partial patches, context-only output, unsafe targets, renames, and ambiguous mixed edits never authorize fallback mutations', () => {
  for (const patch of [
    simplePatch('index.html').replace(' after\n', ''),
    simplePatch('index.html').replace('@@ -1,3 +1,3 @@', '@@ -1,30 +1,30 @@'),
    '--- a/index.html\n+++ b/index.html\n@@ -1,2 +1,2 @@\n first\n second\n',
    simplePatch('../outside.html'), simplePatch('.git/config.js'), simplePatch('src/CON.js'),
    simplePatch('C:\\Other\\index.html'), simplePatch('C:\\Project\\other.html'),
    simplePatch('index.html').replace('+++ b/index.html', '+++ b/other.html'),
    simplePatch('index.html').replace('--- a/index.html', '--- /dev/null'),
    simplePatch('index.html') + 'This is only an explanation.\n',
  ]) assert.equal(extractDirectFileEdits(fence('diff', patch), options).length, 0, patch)
  assert.equal(extractDirectFileEdits(fence('diff', simplePatch('index.html')) + '\n' + fence('index.html'), options).length, 0)
  assert.equal(extractDirectFileEdits('```diff\n' + simplePatch('index.html'), options).length, 0)
  assert.equal(extractDirectFileEdits(fence('diff', simplePatch('index.html')), { ...options, userRequest: 'Explica este parche.' }).length, 0)
  assert.equal(extractDirectFileEdits(fence('diff file=other.html', simplePatch('index.html')), options).length, 0)
})
