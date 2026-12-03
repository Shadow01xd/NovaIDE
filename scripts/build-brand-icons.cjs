#!/usr/bin/env node
'use strict';

// Derive every app icon from the approved transparent artwork. No drawing,
// background replacement, cropping, or third-party image tooling is involved.
// Usage: node scripts/build-brand-icons.cjs [source.png] [output-directory]
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = path.resolve(__dirname, '..');
const sourcePath = path.resolve(process.argv[2] || path.join(root, 'public/branding/nvcode-mark.png'));
const outputDir = path.resolve(process.argv[3] || path.join(root, 'build/icons'));
const { decodePng, encodePng } = require('./brand-png.cjs');
const sizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024];

function squareImage(image) {
  const size = Math.max(image.width, image.height);
  if (image.width === image.height) return { size, rgba: image.rgba };
  const rgba = Buffer.alloc(size * size * 4);
  const left = Math.floor((size - image.width) / 2);
  const top = Math.floor((size - image.height) / 2);
  for (let y = 0; y < image.height; y++) {
    image.rgba.copy(rgba, ((y + top) * size + left) * 4, y * image.width * 4, (y + 1) * image.width * 4);
  }
  return { size, rgba };
}

function lanczos(distance) {
  const x = Math.abs(distance);
  if (x < 1e-8) return 1;
  if (x >= 3) return 0;
  return (3 * Math.sin(Math.PI * x) * Math.sin(Math.PI * x / 3)) / (Math.PI * Math.PI * x * x);
}

function resize(image, targetSize) {
  if (image.size === targetSize) return image.rgba;
  const sourceSize = image.size;
  const scale = targetSize / sourceSize;
  const filterScale = Math.min(1, scale);
  const radius = 3 / filterScale;
  const weights = Array.from({ length: targetSize }, (_, destination) => {
    const center = (destination + 0.5) / scale - 0.5;
    const samples = [];
    let total = 0;
    for (let source = Math.ceil(center - radius); source <= Math.floor(center + radius); source++) {
      const weight = lanczos((source - center) * filterScale);
      if (!weight) continue;
      samples.push([Math.max(0, Math.min(sourceSize - 1, source)), weight]);
      total += weight;
    }
    return samples.map(([source, weight]) => [source, weight / total]);
  });
  // Filter premultiplied colors so transparent pixels cannot introduce a dark
  // or white fringe around the planet's existing glow.
  const horizontal = new Float32Array(sourceSize * targetSize * 4);
  for (let y = 0; y < sourceSize; y++) {
    for (let x = 0; x < targetSize; x++) {
      const destination = (y * targetSize + x) * 4;
      for (const [sourceX, weight] of weights[x]) {
        const source = (y * sourceSize + sourceX) * 4;
        const alpha = image.rgba[source + 3] / 255;
        horizontal[destination] += image.rgba[source] * alpha * weight;
        horizontal[destination + 1] += image.rgba[source + 1] * alpha * weight;
        horizontal[destination + 2] += image.rgba[source + 2] * alpha * weight;
        horizontal[destination + 3] += alpha * weight;
      }
    }
  }
  const output = Buffer.alloc(targetSize * targetSize * 4);
  for (let y = 0; y < targetSize; y++) {
    for (let x = 0; x < targetSize; x++) {
      let red = 0, green = 0, blue = 0, alpha = 0;
      for (const [sourceY, weight] of weights[y]) {
        const source = (sourceY * targetSize + x) * 4;
        red += horizontal[source] * weight;
        green += horizontal[source + 1] * weight;
        blue += horizontal[source + 2] * weight;
        alpha += horizontal[source + 3] * weight;
      }
      const destination = (y * targetSize + x) * 4;
      const clamp = value => Math.max(0, Math.min(255, Math.round(value)));
      output[destination + 3] = clamp(alpha * 255);
      if (output[destination + 3]) {
        output[destination] = clamp(red / alpha);
        output[destination + 1] = clamp(green / alpha);
        output[destination + 2] = clamp(blue / alpha);
      }
    }
  }
  return output;
}

function makeIco(images) {
  const iconSizes = sizes.filter(size => size <= 256);
  const directory = Buffer.alloc(6 + 16 * iconSizes.length);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(iconSizes.length, 4);
  let offset = directory.length;
  for (const [index, size] of iconSizes.entries()) {
    const entry = 6 + index * 16;
    directory[entry] = directory[entry + 1] = size === 256 ? 0 : size;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(images.get(size).length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += images.get(size).length;
  }
  return Buffer.concat([directory, ...iconSizes.map(size => images.get(size))]);
}

function makeIcns(images) {
  const types = [['icp4', 16], ['icp5', 32], ['icp6', 64], ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024], ['ic11', 32], ['ic12', 64], ['ic13', 256], ['ic14', 512]];
  const entries = types.map(([type, size]) => {
    const header = Buffer.alloc(8);
    header.write(type, 0, 'ascii');
    header.writeUInt32BE(images.get(size).length + 8, 4);
    return Buffer.concat([header, images.get(size)]);
  });
  const header = Buffer.alloc(8);
  header.write('icns', 0, 'ascii');
  header.writeUInt32BE(8 + entries.reduce((total, entry) => total + entry.length, 0), 4);
  return Buffer.concat([header, ...entries]);
}

function alphaCounts(rgba) {
  const counts = { transparent: 0, translucent: 0, opaque: 0 };
  for (let offset = 3; offset < rgba.length; offset += 4) {
    counts[rgba[offset] === 0 ? 'transparent' : rgba[offset] === 255 ? 'opaque' : 'translucent']++;
  }
  return counts;
}

function main() {
  const sourceBytes = fs.readFileSync(sourcePath);
  const source = decodePng(sourceBytes);
  const sourceAlpha = alphaCounts(source.rgba);
  if (!sourceAlpha.transparent || !sourceAlpha.opaque) throw new Error('Use the approved transparent mark with transparent background and opaque planet bodies.');
  const square = squareImage(source);
  const images = new Map();
  const files = {};
  fs.mkdirSync(outputDir, { recursive: true });
  const write = (name, bytes, metadata = {}) => {
    fs.writeFileSync(path.join(outputDir, name), bytes);
    files[name] = { ...metadata, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  };
  for (const size of sizes) {
    const rgba = resize(square, size);
    const bytes = encodePng(size, rgba);
    const decoded = decodePng(bytes);
    if (decoded.width !== size || decoded.height !== size || !decoded.rgba.equals(rgba)) throw new Error(`PNG verification failed for ${size}px.`);
    const alpha = alphaCounts(rgba);
    if (!alpha.transparent || alpha.transparent === size * size) throw new Error(`Transparency verification failed for ${size}px.`);
    images.set(size, bytes);
    write(`${size}x${size}.png`, bytes, { width: size, height: size, alpha });
  }
  write('icon.png', images.get(1024), { width: 1024, height: 1024 });
  const ico = makeIco(images);
  if (ico.readUInt16LE(2) !== 1 || ico.readUInt16LE(4) !== 7) throw new Error('ICO header verification failed.');
  for (let index = 0; index < ico.readUInt16LE(4); index++) {
    const entry = 6 + index * 16;
    const size = ico[entry] || 256;
    const length = ico.readUInt32LE(entry + 8);
    const offset = ico.readUInt32LE(entry + 12);
    const png = ico.subarray(offset, offset + length);
    if (!png.equals(images.get(size)) || decodePng(png).width !== size) throw new Error(`ICO entry verification failed for ${size}px.`);
  }
  write('icon.ico', ico, { sizes: sizes.filter(size => size <= 256) });
  const icns = makeIcns(images);
  if (icns.toString('ascii', 0, 4) !== 'icns' || icns.readUInt32BE(4) !== icns.length) throw new Error('ICNS header verification failed.');
  for (let offset = 8; offset < icns.length;) {
    const length = icns.readUInt32BE(offset + 4);
    const png = icns.subarray(offset + 8, offset + length);
    const decoded = decodePng(png);
    if (length < 8 || !png.equals(images.get(decoded.width)) || decoded.width !== decoded.height) throw new Error('ICNS entry verification failed.');
    offset += length;
  }
  write('icon.icns', icns, { sizes: [16, 32, 64, 128, 256, 512, 1024] });
  const manifest = {
    source: path.relative(root, sourcePath).replaceAll(path.sep, '/'),
    sourceSha256: crypto.createHash('sha256').update(sourceBytes).digest('hex'),
    sourceWidth: source.width,
    sourceHeight: source.height,
    sourceAlpha,
    method: 'Centered transparent square; premultiplied-alpha Lanczos3 resampling; no redraw or crop.',
    files,
  };
  fs.writeFileSync(path.join(outputDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Generated and verified ${Object.keys(files).length} NVCode icons in ${path.relative(root, outputDir) || '.'}`);
}

try { main(); } catch (error) {
  console.error(`NVCode icon generation failed: ${error.message}`);
  process.exitCode = 1;
}
