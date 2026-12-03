import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../src/renderer/utils/edit-evidence.js', import.meta.url), 'utf8');
const { describeEditEvidence, assessRequestedEdits } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const path = 'C:/project/index.html';
const original = '<!doctype html><html><head><title>GPU</title><style>.hero { color: blue; }</style></head><body><main class="hero"><img src="gpu-old.jpg"><button>Comprar</button></main></body></html>';
const assess = (request, before = original, after = original) => assessRequestedEdits(request, [{ path, before, after }]);

test('removing a duplicate empty document cannot count as design or added imagery', () => {
  const before = '<html><body></body></html>' + original;
  const result = assess("mejora el diseño y mete img de las gpu's", before, original);
  assert.deepEqual(result.missing, ['No hay imágenes nuevas ni cambios en sus fuentes.', 'El estilo visual sigue igual.']);
  assert.match(result.summary, /CSS\/estilos: sin cambios/);
  assert.match(result.summary, /Imágenes\/fuentes: sin cambios/);
  assert.match(result.summary, /body: sin cambios/);
});

test('observable stylesheet and image source changes satisfy these limited checks', () => {
  const after = original.replace('color: blue', 'color: cyan').replace('gpu-old.jpg', 'gpu-new.jpg');
  assert.deepEqual(assess('Mejora el diseño y agrega imágenes nuevas', original, after).missing, []);
  assert.match(describeEditEvidence(path, original, after), /CSS\/estilos: modificados/);
  assert.match(describeEditEvidence(path, original, after), /1 nuevas, 1 retiradas/);
});

test('image presence or alt text changes do not count as an image addition', () => {
  assert.equal(assess('Agrega imágenes de GPU').missing.length, 1);
  assert.equal(assess('Agrega una imagen de GPU').missing.length, 1);
  assert.equal(assess('Add one image').missing.length, 1);
  const result = assess('Add new GPU images', original, original.replace('src="gpu-old.jpg"', 'src="gpu-old.jpg" alt="GPU"'));
  assert.equal(result.missing.length, 1);
  assert.equal(assess('Añade una foto', original, original.replace('<button>', '<img src="gpu-old.jpg"><button>')).missing.length, 1);
});

test('copying the existing GPU document tail into an empty title does not invent design or imagery evidence', () => {
  const prefix = '<!doctype html><html><head><title></title></head><body></body></html>';
  const before = prefix + original;
  const tail = original.slice(original.indexOf('<title>'));
  const after = before.replace('<title></title>', tail);
  const result = assess('Mejora el diseño y mete img de las GPU', before, after);
  assert.deepEqual(result.missing, ['No hay imágenes nuevas ni cambios en sus fuentes.', 'El estilo visual sigue igual.']);
  assert.match(result.summary, /CSS\/estilos: sin cambios/);
  assert.match(result.summary, /Imágenes\/fuentes: sin cambios \(1 referencias\)/);
  assert.match(result.summary, /body: sin cambios/);
});

test('exact duplicate stylesheets, inline styles and existing image sources do not satisfy image additions', () => {
  const before = original.replace('<main ', '<main style="color:blue" ');
  const after = before.replace('</head>', '<style>.hero{color:blue;}</style></head>')
    .replace('<button>', '<img src="gpu-old.jpg"><button>');
  const result = assess('Mejora los estilos y agrega imágenes', before, after);
  assert.equal(result.missing.includes('No hay imágenes nuevas ni cambios en sus fuentes.'), true);
  assert.match(result.summary, /CSS\/estilos: sin cambios/);
});

test('image source normalization deduplicates srcset, equivalent HTML ampersands and URL host case', () => {
  const before = original.replace('src="gpu-old.jpg"', 'src="https://EXAMPLE.com/gpu.jpg?a=1&amp;b=2" srcset="one.jpg 1x, two.jpg 2x"');
  const after = before.replace('<button>', '<img src="https://example.com/gpu.jpg?a=1&b=2" srcset="one.jpg 2x, two.jpg 3x"><button>');
  const result = assess('Agrega imágenes', before, after);
  assert.equal(result.missing.length, 1);
  assert.match(result.summary, /Imágenes\/fuentes: sin cambios/);
});

test('moving an already observed image source to another edited file does not add a distinct image', () => {
  const result = assessRequestedEdits('Add new images', [
    { path, before: original, after: original.replace('<img src="gpu-old.jpg">', '') },
    { path: 'C:/project/gallery.html', before: '<html><body></body></html>', after: '<html><body><img src="gpu-old.jpg"></body></html>' },
  ]);
  assert.deepEqual(result.missing, ['No hay imágenes nuevas ni cambios en sus fuentes.']);
});

test('deleting the page does not fulfill a positive design request', () => {
  assert.equal(assess('Mejora todo el diseño y agrega una imagen', original, '').missing.length, 2);
});

test('neutral title, docs and refactoring requests do not acquire visual requirements', () => {
  const after = original.replace('<title>GPU</title>', '<title>GPU Pro</title>');
  for (const request of ['Cambia el título de Diseño', 'Refactoriza el código', 'Corrige el título', 'Add width to images']) {
    assert.deepEqual(assess(request, original, after).missing, [], request);
  }
  assert.deepEqual(assessRequestedEdits('Mejora el diseño y agrega imágenes', [{ path: 'readme.md', before: 'a', after: 'b' }]).missing, []);
  assert.deepEqual(assessRequestedEdits('Mejora el diseño', [{ path: 'logic.js', before: 'a', after: 'b' }]).missing, []);
});

test('negative image and design instructions do not become positive requirements', () => {
  for (const request of [
    'No agregues imágenes', 'Mejora el diseño sin añadir nuevas fotos', 'Do not add images',
    'No quiero que agregues imágenes', 'No cambies el diseño', 'Improve the design without adding images',
  ]) {
    const result = assess(request);
    assert.equal(result.missing.includes('No hay imágenes nuevas ni cambios en sus fuentes.'), false, request);
    if (/No cambies/.test(request)) assert.deepEqual(result.missing, []);
  }
  assert.equal(assess('No cambies el título y agrega imágenes').missing.length, 1);
});

test('class, width, inline style and genuine primary body layout changes are observable', () => {
  for (const after of [
    original.replace('class="hero"', 'class="hero gallery"'),
    original.replace('<img ', '<img width="800" '),
    original.replace('<main ', '<main style="display:grid" '),
    original.replace('<button>', '<section><button>').replace('</button>', '</button></section>'),
  ]) assert.deepEqual(assess('Modifica el diseño', original, after).missing, []);
});

test('EOL, CSS formatting, comments and class ordering are not evidence of a visual change', () => {
  const before = original.replace('class="hero"', 'class="hero active"');
  const after = before.replace('class="hero active"', 'class="active hero"').replace('.hero { color: blue; }', '/* styling */\r\n.hero{\ncolor:blue;\n}');
  assert.deepEqual(assess('Mejora el diseño', before, after).missing, ['El estilo visual sigue igual.']);
});

test('new standalone CSS and background image references are counted across files', () => {
  const result = assessRequestedEdits('Improve the design and add images', [
    { path, before: original, after: original },
    { path: 'C:/project/styles.css', before: '', after: '.hero{background-image:url("gpu-new.webp");color:red}' },
  ]);
  assert.deepEqual(result.missing, []);
  assert.match(result.summary, /1 nuevas/);
});

test('repeated edits are assessed against the original and final file states', () => {
  const changed = original.replace('gpu-old.jpg', 'gpu-new.jpg').replace('blue', 'red');
  const result = assessRequestedEdits('Improve the design and add images', [
    { path: 'C:\\project\\index.html', before: original, after: changed },
    { path: 'c:/PROJECT/index.html', before: changed, after: original },
  ]);
  assert.equal(result.missing.length, 2);
});

test('source examples in scripts and HTML comments are not image or styling changes', () => {
  const after = original.replace('</body>', '<!-- <img src="example.jpg"> --><script>const example="<img src=\'example.jpg\'>";</script></body>');
  const result = assess('Mejora el diseño y agrega imágenes', original, after);
  assert.equal(result.missing.length, 2);
  assert.match(describeEditEvidence('script.js', 'one', 'two'), /contenido modificado/);
});
