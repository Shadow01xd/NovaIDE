const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const diff = require('diff');
const { applyUnifiedDiff } = require('../src/main/tools/apply-diff');

function fixture(t, content) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nvcode-apply-diff-'));
  const file = path.join(directory, 'current.txt');
  fs.writeFileSync(file, content);
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('nvcode-apply-diff-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return file;
}
const patch = '--- a/current.txt\n+++ b/current.txt\n@@ -1,3 +1,3 @@\n intro\n-old\n+new\n footer\n';

test('a complete exact-context patch changes the requested file and preserves its Windows line endings', t => {
  const file = fixture(t, 'intro\r\nold\r\nfooter\r\n');
  const result = applyUnifiedDiff(file, patch);
  assert.equal(result.success, true, result.error);
  assert.equal(result.content, 'intro\r\nnew\r\nfooter\r\n');
  assert.equal(fs.readFileSync(file, 'utf8'), result.content);
});

test('line-number drift is allowed only when the entire hunk context matches exactly', t => {
  const file = fixture(t, 'new preface\nintro\nold\nfooter\n');
  const result = applyUnifiedDiff(file, patch);
  assert.equal(result.success, true, result.error);
  assert.equal(fs.readFileSync(file, 'utf8'), 'new preface\nintro\nnew\nfooter\n');
});

test('a stale context rejected by exact matching is never forced through fuzz tolerance', t => {
  const content = 'CURRENT header\none\nold\nthree\nfooter\n';
  const file = fixture(t, content);
  const stale = '--- a/current.txt\n+++ b/current.txt\n@@ -1,5 +1,5 @@\n STALE header\n one\n-old\n+new\n three\n footer\n';
  assert.notEqual(diff.applyPatch(content, stale, { fuzzFactor: 2 }), false, 'This reproduces the formerly forced stale-context edit.');
  assert.equal(applyUnifiedDiff(file, stale).success, false);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});

test('multi-file responses fail before any file is changed instead of silently applying the first patch', t => {
  const file = fixture(t, 'intro\nold\nfooter\n');
  const second = patch.replaceAll('current.txt', 'other.txt');
  const result = applyUnifiedDiff(file, patch + second);
  assert.equal(result.success, false);
  assert.match(result.error, /exactly one file/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'intro\nold\nfooter\n');
});

test('no-op, truncated, rename, wrong-target, and headerless patches fail without a disk write', t => {
  const content = 'intro\nold\nfooter\n';
  const file = fixture(t, content);
  const cases = [
    '--- a/current.txt\n+++ b/current.txt\n@@ -1,3 +1,3 @@\n intro\n old\n footer\n',
    patch.replace('-old\n+new\n', '-old\n+old\n'),
    patch.replace(' footer\n', ''),
    patch.replace('+++ b/current.txt', '+++ b/renamed.txt'),
    patch.replaceAll('current.txt', 'other.txt'),
    patch.split('\n').slice(2).join('\n'),
    '',
  ];
  for (const input of cases) {
    assert.equal(applyUnifiedDiff(file, input).success, false, input);
    assert.equal(fs.readFileSync(file, 'utf8'), content);
  }
});
