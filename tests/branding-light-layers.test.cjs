'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { decodePng } = require('../scripts/brand-png.cjs');

const branding = path.resolve(__dirname, '../public/branding');
const names = ['bodies', 'rim-first', 'rim-second', 'atmosphere', 'junction'];
const sourceSha256 = '0606d1a7987a367563da0189e7e9e6f7e6e71177dfa02821fe48bb99a76e15ea';
let cached;

function assets() {
  if (cached) return cached;
  const sourceBytes = fs.readFileSync(path.join(branding, 'nvcode-source.png'));
  const source = decodePng(sourceBytes);
  const metadata = JSON.parse(fs.readFileSync(path.join(branding, 'source.json'), 'utf8'));
  const images = Object.fromEntries(names.map(name => [name, decodePng(fs.readFileSync(path.join(branding, 'layers', `${name}.png`)))]));
  cached = { sourceBytes, source, metadata, images };
  return cached;
}

function pixel(image, x, y) {
  const offset = (y * image.width + x) * 4;
  return image.rgba.subarray(offset, offset + 4);
}

function localEnergy(image, x, y, radius = 12) {
  let sum = 0;
  for (let row = y - radius; row <= y + radius; row++) {
    for (let column = x - radius; column <= x + radius; column++) {
      const rgba = pixel(image, column, row);
      sum += (rgba[0] + rgba[1] + rgba[2]) * rgba[3] / 255;
    }
  }
  return sum;
}

// Independent conic evaluation of the measured source silhouettes. Negative
// values identify interior pixels without depending on the extraction script.
function ellipseValue(ellipse, x, y) {
  const u = (x - ellipse.origin.x) / ellipse.origin.scale;
  const v = (y - ellipse.origin.y) / ellipse.origin.scale;
  const [a, b, c, d, e] = ellipse.coefficients;
  return a * u * u + b * u * v + c * v * v + d * u + e * v - 1;
}

test('lighting textures retain the official source dimensions and provide distinct transparent layers', () => {
  const { sourceBytes, source, images } = assets();
  assert.equal(crypto.createHash('sha256').update(sourceBytes).digest('hex'), sourceSha256);
  assert.equal(source.width, 1254);
  assert.equal(source.height, 1254);
  const hashes = new Set();
  for (const name of names) {
    const image = images[name];
    assert.equal(image.width, source.width, `${name} width`);
    assert.equal(image.height, source.height, `${name} height`);
    for (const [x, y] of [[0, 0], [1253, 0], [0, 1253], [1253, 1253]]) {
      assert.equal(pixel(image, x, y)[3], 0, `${name} corner must remain transparent`);
    }
    assert.ok(image.rgba.some((value, index) => index % 4 !== 3 && value > 0), `${name} must contain source texture`);
    hashes.add(crypto.createHash('sha256').update(image.rgba).digest('hex'));
  }
  assert.equal(hashes.size, names.length, 'The layers must carry distinct image content');
});

test('fixed planet layer preserves opaque dark bodies without baking in bright rims', () => {
  const { images } = assets();
  const bodies = images.bodies;
  for (const [x, y] of [[496, 560], [772, 780], [380, 650], [800, 900]]) {
    assert.equal(pixel(bodies, x, y)[3], 255, `Planet geometry at ${x},${y} must stay opaque`);
  }
  for (const [x, y] of [[380, 650], [800, 900]]) {
    assert.ok(Math.max(...pixel(bodies, x, y).subarray(0, 3)) < 32, 'Dark body texture must remain dark');
  }
  let brightest = 0;
  for (let index = 0; index < bodies.rgba.length; index++) {
    if (index % 4 !== 3) brightest = Math.max(brightest, bodies.rgba[index]);
  }
  assert.ok(brightest < 90, 'Bright blue and white emission belongs in independently animated layers');
});

test('additive layers reconstruct the original composition and colors over black', () => {
  const { source, images } = assets();
  const body = images.bodies.rgba;
  const emission = names.slice(1).map(name => images[name].rgba);
  let maximumError = 0;
  let absoluteError = 0;
  for (let index = 0; index < source.rgba.length; index += 4) {
    for (let channel = 0; channel < 3; channel++) {
      let reconstructed = body[index + channel] * body[index + 3] / 255;
      for (const layer of emission) reconstructed += layer[index + channel] * layer[index + 3] / 255;
      const error = Math.abs(Math.round(reconstructed) - source.rgba[index + channel]);
      maximumError = Math.max(maximumError, error);
      absoluteError += error;
    }
  }
  assert.ok(maximumError <= 2, `Source reconstruction changed a channel by ${maximumError}; only near-black background noise may be omitted`);
  assert.ok(absoluteError / (source.width * source.height * 3) < 0.5, 'The overall source composition must remain intact');
});

test('each rim illuminates its own source limb and the front planet occludes the first rim', () => {
  const { images, metadata } = assets();
  const first = images['rim-first'];
  const second = images['rim-second'];
  assert.ok(localEnergy(first, 516, 310) > 1000, 'First rim must retain the upper source limb');
  assert.ok(localEnergy(first, 320, 388) > 1000, 'First rim must retain the left source limb');
  assert.ok(localEnergy(second, 510, 790) > 1000, 'Second rim must retain its illuminated left limb');
  assert.ok(localEnergy(second, 934, 570) > 1000, 'Second rim must retain its upper-right source limb');
  assert.ok(localEnergy(first, 516, 310) > localEnergy(second, 516, 310) * 10, 'First limb must be controlled by its own layer');
  assert.ok(localEnergy(second, 934, 570) > localEnergy(first, 934, 570) * 10, 'Second limb must be controlled by its own layer');
  let hiddenEmission = 0;
  for (let y = 0; y < first.height; y++) for (let x = 0; x < first.width; x++) {
    if (ellipseValue(metadata.silhouettes[1], x, y) >= -0.05) continue;
    const rgba = pixel(first, x, y);
    hiddenEmission += (rgba[0] + rgba[1] + rgba[2]) * rgba[3] / 255;
  }
  assert.equal(hiddenEmission, 0, 'The rear rim must not shine through the front planet body');
});

test('junction isolates the authentic white-blue flare while atmosphere retains broad blue bloom', () => {
  const { images, metadata } = assets();
  const junction = images.junction;
  let redEnergy = 0, weightedX = 0, weightedY = 0, maximumRed = 0;
  for (let y = 0; y < junction.height; y++) for (let x = 0; x < junction.width; x++) {
    const rgba = pixel(junction, x, y);
    const red = rgba[0] * rgba[3] / 255;
    redEnergy += red;
    weightedX += x * red;
    weightedY += y * red;
    maximumRed = Math.max(maximumRed, red);
  }
  assert.ok(redEnergy > 10000 && maximumRed > 150, 'Junction layer must contain a strong white source flare');
  assert.ok(Math.abs(weightedX / redEnergy - 677) < 50, 'Junction must remain at the original overlap');
  assert.ok(Math.abs(weightedY / redEnergy - 554) < 35, 'Junction must remain at the original overlap');
  const atmosphere = images.atmosphere;
  let blueEnergy = 0, red = 0, exteriorEnergy = 0, litPixels = 0;
  for (let y = 0; y < atmosphere.height; y++) for (let x = 0; x < atmosphere.width; x++) {
    const rgba = pixel(atmosphere, x, y);
    const alpha = rgba[3] / 255;
    blueEnergy += rgba[2] * alpha;
    red += rgba[0] * alpha;
    if (rgba[0] + rgba[1] + rgba[2] > 3 && alpha > 0) litPixels++;
    if (metadata.silhouettes.every(ellipse => ellipseValue(ellipse, x, y) > 0)) exteriorEnergy += (rgba[0] + rgba[1] + rgba[2]) * alpha;
  }
  assert.ok(blueEnergy > red * 1.5, 'The atmosphere must retain the source blue color');
  assert.ok(litPixels > 10000 && exteriorEnergy > 10000, 'Atmosphere must include broad source bloom outside the fixed planet bodies');
});
