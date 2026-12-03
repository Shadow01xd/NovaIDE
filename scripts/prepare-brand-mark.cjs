'use strict';

// Alpha extraction only: the original RGB pixels are never repainted or recolored.
// Measure the actual, slightly elliptical luminous rims, so the dark interiors
// stay opaque without replacing the artwork with newly drawn circular shapes.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { decodePng, encodePng } = require('./brand-png.cjs');

const directory = path.resolve(__dirname, '../public/branding');
const input = process.argv[2] || path.join(directory, 'nvcode-source.png');
const source = fs.readFileSync(input);
const { width, height, rgba } = decodePng(source);
if (width !== height) throw new Error('The official source must retain its square aspect ratio.');
fs.mkdirSync(directory, { recursive: true });
fs.writeFileSync(path.join(directory, 'nvcode-source.png'), source);

function channel(x, y, component) {
  x = Math.round(x); y = Math.round(y);
  return x < 0 || y < 0 || x >= width || y >= height ? 0 : rgba[(y * width + x) * 4 + component];
}

function solveLeastSquares(rows) {
  const count = rows[0].length;
  const matrix = Array.from({ length: count }, () => new Array(count + 1).fill(0));
  for (const row of rows) for (let i = 0; i < count; i++) {
    for (let j = 0; j < count; j++) matrix[i][j] += row[i] * row[j];
    matrix[i][count] += row[i];
  }
  for (let column = 0; column < count; column++) {
    let pivot = column;
    for (let row = column + 1; row < count; row++) {
      if (Math.abs(matrix[row][column]) > Math.abs(matrix[pivot][column])) pivot = row;
    }
    [matrix[pivot], matrix[column]] = [matrix[column], matrix[pivot]];
    if (Math.abs(matrix[column][column]) < 1e-12) throw new Error('The measured rim could not be fitted.');
    const divisor = matrix[column][column];
    for (let j = column; j <= count; j++) matrix[column][j] /= divisor;
    for (let row = 0; row < count; row++) if (row !== column) {
      const factor = matrix[row][column];
      for (let j = column; j <= count; j++) matrix[row][j] -= matrix[column][j] * factor;
    }
  }
  return matrix.map(row => row[count]);
}

function rimDistance(silhouette, x, y) {
  const u = (x - silhouette.origin.x) / silhouette.origin.scale;
  const v = (y - silhouette.origin.y) / silhouette.origin.scale;
  const [a, b, c, d, e] = silhouette.coefficients;
  const value = a * u * u + b * u * v + c * v * v + d * u + e * v - 1;
  const gradient = Math.hypot(2 * a * u + b * v + d, 2 * c * v + b * u + e);
  return value * silhouette.origin.scale / Math.max(gradient, 1e-12);
}

function fitRim(cx, cy, radius, arcs) {
  const points = [];
  for (const [first, last] of arcs) for (let degrees = first; degrees <= last; degrees++) {
    const angle = degrees * Math.PI / 180, dx = Math.cos(angle), dy = Math.sin(angle);
    let best = 0, bestRadius = radius;
    for (let r = radius - width * .028; r <= radius + width * .028; r += .25) {
      // Blue clips in the brightest parts of the source. The strongest edge in
      // any original channel follows the limb rather than the outer blue bloom.
      for (let component = 0; component < 3; component++) {
        const gradient = channel(cx + dx * (r - 1.5), cy + dy * (r - 1.5), component)
          - channel(cx + dx * (r + 1.5), cy + dy * (r + 1.5), component);
        if (gradient > best) { best = gradient; bestRadius = r; }
      }
    }
    if (best >= 20) points.push([cx + dx * bestRadius, cy + dy * bestRadius]);
  }
  if (points.length < 30) throw new Error('Could not measure the official planetary rim.');
  let retained = points;
  let silhouette;
  for (let iteration = 0; iteration < 3; iteration++) {
    const rows = retained.map(([x, y]) => {
      const u = (x - cx) / radius, v = (y - cy) / radius;
      return [u * u, u * v, v * v, u, v];
    });
    silhouette = { origin: { x: cx, y: cy, scale: radius }, coefficients: solveLeastSquares(rows) };
    const next = points.filter(([x, y]) => Math.abs(rimDistance(silhouette, x, y)) < 2);
    if (next.length === retained.length) break;
    if (next.length < 30) throw new Error('Insufficient reliable planetary rim measurements.');
    retained = next;
  }
  const [a, b, c, d, e] = silhouette.coefficients;
  const determinant = 4 * a * c - b * b;
  if (a <= 0 || c <= 0 || determinant <= 0) throw new Error('The measured rim is not an ellipse.');
  const u = (b * e - 2 * c * d) / determinant;
  const v = (b * d - 2 * a * e) / determinant;
  const value = 1 - a * u * u - b * u * v - c * v * v - d * u - e * v;
  const eigenvalue = Math.hypot(a - c, b);
  silhouette.x = cx + u * radius;
  silhouette.y = cy + v * radius;
  silhouette.minorRadius = radius * Math.sqrt(value / ((a + c + eigenvalue) / 2));
  silhouette.majorRadius = radius * Math.sqrt(value / ((a + c - eigenvalue) / 2));
  silhouette.angle = Math.atan2(b, a - c) * 90 / Math.PI;
  silhouette.samples = retained.length;
  silhouette.rmsError = Math.sqrt(retained.reduce((sum, [x, y]) => sum + rimDistance(silhouette, x, y) ** 2, 0) / retained.length);
  if (silhouette.rmsError > 1) throw new Error('Planetary rim measurements exceed one pixel of fitting error.');
  return silhouette;
}

const silhouettes = [
  fitRim(width * .394, height * .451, width * .211, [[-175, -10]]),
  // The overlapping white flare hides the middle arc; measure the two visible
  // arcs on either side so the flare does not pull the silhouette out of shape.
  fitRim(width * .617, height * .630, width * .212, [[-175, -138], [-88, -20]]),
];
const alpha = Buffer.from(rgba);
for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
  const i = (y * width + x) * 4;
  const distance = Math.min(...silhouettes.map(silhouette => rimDistance(silhouette, x, y)));
  const silhouette = Math.max(0, Math.min(1, .5 - distance));
  const light = Math.max(rgba[i], rgba[i + 1], rgba[i + 2]);
  // Outside the bodies, opacity follows the source light instead of turning
  // dim blue bloom into an opaque black halo on a lighter UI background.
  const glow = Math.max(0, Math.min(1, (light - 2) / 253));
  alpha[i + 3] = Math.round(255 * Math.max(silhouette, glow));
}
const mark = encodePng(width, alpha);
fs.writeFileSync(path.join(directory, 'nvcode-mark.png'), mark);
fs.writeFileSync(path.join(directory, 'source.json'), JSON.stringify({
  source: 'nvcode-source.png', mark: 'nvcode-mark.png', width, height,
  sha256: crypto.createHash('sha256').update(source).digest('hex'),
  markSha256: crypto.createHash('sha256').update(mark).digest('hex'),
  processing: 'Every original RGB byte unchanged; alpha matte from measured elliptical limbs and source light; dark interiors opaque.',
  silhouettes,
}, null, 2) + '\n');
console.log(`Prepared official ${width}×${height} mark; RGB preserved.`, silhouettes);
