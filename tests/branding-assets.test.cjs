'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { decodePng } = require('../scripts/brand-png.cjs');

const root = path.resolve(__dirname, '..');
const read = relative => fs.readFileSync(path.join(root, relative));
const sourceSha256 = '0606d1a7987a367563da0189e7e9e6f7e6e71177dfa02821fe48bb99a76e15ea';
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function assertTransparentPng(bytes, expectedSize) {
  assert.ok(bytes.subarray(0, 8).equals(pngSignature), 'Embedded image must be a PNG');
  assert.equal(bytes.toString('ascii', 12, 16), 'IHDR');
  assert.equal(bytes.readUInt32BE(16), expectedSize, 'PNG width');
  assert.equal(bytes.readUInt32BE(20), expectedSize, 'PNG height');
  assert.equal(bytes[24], 8, 'PNG bit depth');
  assert.equal(bytes[25], 6, 'PNG must include an alpha channel');
  const image = decodePng(bytes); // Also verifies every chunk checksum and image data length.
  assert.equal(image.rgba[3], 0, 'Top-left corner must stay transparent');
  assert.equal(image.rgba[(expectedSize * expectedSize - 1) * 4 + 3], 0, 'Bottom-right corner must stay transparent');
  assert.ok(image.rgba.some((value, index) => index % 4 === 3 && value === 255), 'The planet bodies must contain opaque pixels');
  return image;
}

test('official source remains the exact supplied attachment', () => {
  const source = read('public/branding/nvcode-source.png');
  assert.equal(crypto.createHash('sha256').update(source).digest('hex'), sourceSha256);
  const image = decodePng(source);
  assert.equal(image.width, 1254);
  assert.equal(image.height, 1254);
});

test('transparent mark preserves every source RGB byte and opaque dark planet bodies', () => {
  const source = decodePng(read('public/branding/nvcode-source.png'));
  const mark = assertTransparentPng(read('public/branding/nvcode-mark.png'), 1254);
  assert.equal(mark.rgba.length, source.rgba.length);
  let changedRgbBytes = 0;
  for (let index = 0; index < source.rgba.length; index++) {
    if (index % 4 !== 3 && source.rgba[index] !== mark.rgba[index]) changedRgbBytes++;
  }
  assert.equal(changedRgbBytes, 0, 'Transparency extraction must not repaint, recolor, or replace any source pixels');
  for (const [x, y] of [[0, 0], [1253, 0], [0, 1253], [1253, 1253]]) {
    assert.equal(mark.rgba[(y * mark.width + x) * 4 + 3], 0, `Corner ${x},${y}`);
  }
  for (const [x, y] of [[496, 560], [772, 780], [380, 650], [800, 900]]) {
    const index = (y * mark.width + x) * 4;
    assert.equal(mark.rgba[index + 3], 255, `Planet body at ${x},${y} must remain opaque`);
  }
  for (const [x, y] of [[380, 650], [800, 900]]) {
    const index = (y * mark.width + x) * 4;
    assert.ok(Math.max(...mark.rgba.subarray(index, index + 3)) < 32, 'Checked body sample must actually be dark');
  }
});

test('Windows icon contains all required transparent sizes and complete, non-overlapping PNG entries', () => {
  const ico = read('build/icons/icon.ico');
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  assert.equal(ico.readUInt16LE(0), 0, 'ICO reserved field');
  assert.equal(ico.readUInt16LE(2), 1, 'ICO file type');
  assert.equal(ico.readUInt16LE(4), sizes.length, 'Windows icon size count');
  let previousEnd = 6 + sizes.length * 16;
  for (const [index, size] of sizes.entries()) {
    const entry = 6 + index * 16;
    assert.equal(ico[entry] || 256, size, 'ICO entry width');
    assert.equal(ico[entry + 1] || 256, size, 'ICO entry height');
    assert.equal(ico.readUInt16LE(entry + 4), 1, 'ICO color planes');
    assert.equal(ico.readUInt16LE(entry + 6), 32, 'ICO color depth');
    const length = ico.readUInt32LE(entry + 8);
    const offset = ico.readUInt32LE(entry + 12);
    assert.ok(length > 0 && offset >= previousEnd && offset + length <= ico.length, 'ICO entry must stay within the file and not overlap');
    const png = ico.subarray(offset, offset + length);
    assertTransparentPng(png, size);
    assert.ok(png.equals(read(`build/icons/${size}x${size}.png`)), 'ICO must contain the approved PNG at each size');
    previousEnd = offset + length;
  }
  assert.equal(previousEnd, ico.length, 'ICO must have no trailing or missing image data');
});

test('macOS icon contains valid standard and Retina PNG dimensions through 1024 pixels', () => {
  const icns = read('build/icons/icon.icns');
  assert.equal(icns.toString('ascii', 0, 4), 'icns');
  assert.equal(icns.readUInt32BE(4), icns.length, 'ICNS container length');
  const expected = new Map(Object.entries({ icp4: 16, icp5: 32, icp6: 64, ic07: 128, ic08: 256, ic09: 512, ic10: 1024, ic11: 32, ic12: 64, ic13: 256, ic14: 512 }));
  let offset = 8;
  while (offset < icns.length) {
    assert.ok(offset + 8 <= icns.length, 'ICNS chunk header must be complete');
    const type = icns.toString('ascii', offset, offset + 4);
    const length = icns.readUInt32BE(offset + 4);
    assert.ok(expected.has(type), `Unexpected or duplicate ICNS type ${type}`);
    assert.ok(length > 8 && offset + length <= icns.length, 'ICNS image data must stay inside the container');
    const size = expected.get(type);
    const png = icns.subarray(offset + 8, offset + length);
    assertTransparentPng(png, size);
    assert.ok(png.equals(read(`build/icons/${size}x${size}.png`)), 'ICNS must contain the approved PNG at each size');
    expected.delete(type);
    offset += length;
  }
  assert.equal(offset, icns.length);
  assert.equal(expected.size, 0, 'All standard and Retina icon dimensions must be present');
});
