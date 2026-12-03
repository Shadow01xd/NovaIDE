'use strict';

// Separate the approved source pixels into static bodies and additive light.
// All textures retain the original canvas, placement and measured silhouettes.
// Usage: node scripts/build-brand-light-layers.cjs
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { decodePng, encodePng } = require('./brand-png.cjs');

const directory = path.resolve(__dirname, '../public/branding');
const output = path.join(directory, 'layers');
const sourceBytes = fs.readFileSync(path.join(directory, 'nvcode-source.png'));
const source = decodePng(sourceBytes);
const metadata = JSON.parse(fs.readFileSync(path.join(directory, 'source.json'), 'utf8'));
const { width, height, rgba } = source;
if (width !== height) throw new Error('The official source must keep its square canvas.');
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
if (sha256(sourceBytes) !== metadata.sha256) throw new Error('The official source does not match its recorded identity.');
const names = ['bodies', 'rim-first', 'rim-second', 'atmosphere', 'junction'];
const textures = Object.fromEntries(names.map(name => [name, Buffer.alloc(rgba.length)]));
const statistics = Object.fromEntries(names.map(name => [name, { pixels: 0, red: 0, green: 0, blue: 0 }]));

const clamp = value => Math.max(0, Math.min(1, value));
function smoothstep(first, last, value) {
  const t = clamp((value - first) / (last - first));
  return t * t * (3 - 2 * t);
}

function distance(ellipse, x, y) {
  const u = (x - ellipse.origin.x) / ellipse.origin.scale;
  const v = (y - ellipse.origin.y) / ellipse.origin.scale;
  const [a, b, c, d, e] = ellipse.coefficients;
  const value = a * u * u + b * u * v + c * v * v + d * u + e * v - 1;
  const gradient = Math.hypot(2 * a * u + b * v + d, 2 * c * v + b * u + e);
  return value * ellipse.origin.scale / Math.max(gradient, 1e-12);
}

// Measure the authentic white-blue junction from source pixels, localized to
// the overlap so the unrelated white highlight on the upper rim is excluded.
let weightSum = 0, weightedX = 0, weightedY = 0;
for (let y = Math.floor(height * .38); y < height * .50; y++) {
  for (let x = Math.floor(width * .43); x < width * .64; x++) {
    const i = (y * width + x) * 4;
    const weight = (rgba[i] / 255) ** 3 * Math.exp(-.5 * (
      ((x - width * .55) / (width * .07)) ** 2 + ((y - height * .447) / (height * .04)) ** 2
    ));
    weightSum += weight;
    weightedX += x * weight;
    weightedY += y * weight;
  }
}
if (!weightSum) throw new Error('The authentic white-blue junction could not be located.');
const junction = { x: weightedX / weightSum, y: weightedY / weightSum };
const junctionAngle = -30 * Math.PI / 180;
const cosine = Math.cos(junctionAngle), sine = Math.sin(junctionAngle);
let maxReconstructionError = 0;

for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
  const i = (y * width + x) * 4;
  const firstDistance = distance(metadata.silhouettes[0], x, y);
  const secondDistance = distance(metadata.silhouettes[1], x, y);
  const silhouette = clamp(.5 - Math.min(firstDistance, secondDistance));
  const light = Math.max(rgba[i], rgba[i + 1], rgba[i + 2]);
  // Keep the darkest source texture fixed. Emissive blue/white pixels move to
  // the light layers, allowing the limbs to breathe without fading the bodies.
  const ambientFraction = 1 - smoothstep(10, 140, light);
  const bodies = textures.bodies;
  bodies[i + 3] = Math.round(silhouette * 255);
  for (let component = 0; component < 3; component++) {
    bodies[i + component] = Math.round(rgba[i + component] * ambientFraction);
  }
  if (!bodies[i + 3]) bodies.fill(0, i, i + 4);

  const dx = x - junction.x, dy = y - junction.y;
  const along = dx * cosine + dy * sine;
  const across = -dx * sine + dy * cosine;
  const white = Math.min(rgba[i], rgba[i + 1], rgba[i + 2]) / 255;
  const junctionFraction = .95 * Math.exp(-.5 * (
    (along / (width * .060)) ** 2 + (across / (height * .019)) ** 2
  )) * smoothstep(.12, .80, white);

  const rimWidth = width * .0088;
  // The front planet occludes the rear limb. This prevents a glowing circle
  // from being painted across the front planet's unchanged dark surface.
  const firstRim = Math.exp(-.5 * (firstDistance / rimWidth) ** 2)
    * smoothstep(-1, 2, secondDistance);
  const secondRim = Math.exp(-.5 * (secondDistance / rimWidth) ** 2);
  const rimTotal = Math.max(1, firstRim + secondRim);
  const firstFraction = (1 - junctionFraction) * firstRim / rimTotal * .96;
  const secondFraction = (1 - junctionFraction) * secondRim / rimTotal * .96;

  for (let component = 0; component < 3; component++) {
    const base = Math.round(bodies[i + component] * bodies[i + 3] / 255);
    // Discard only the almost-black background noise. No colored rim, flare,
    // atmospheric glow or dark interior is drawn or replaced with new artwork.
    const target = silhouette > 0 || light > 2 ? rgba[i + component] : 0;
    const residual = Math.max(0, target - base);
    const flare = Math.round(residual * junctionFraction);
    const first = Math.round(residual * (junctionFraction + firstFraction)) - flare;
    const second = Math.round(residual * (junctionFraction + firstFraction + secondFraction)) - flare - first;
    const atmosphere = residual - flare - first - second;
    textures.junction[i + component] = flare;
    textures['rim-first'][i + component] = first;
    textures['rim-second'][i + component] = second;
    textures.atmosphere[i + component] = atmosphere;
    maxReconstructionError = Math.max(maxReconstructionError, Math.abs(base + flare + first + second + atmosphere - rgba[i + component]));
  }
  for (const name of names) {
    const pixels = textures[name];
    if (name !== 'bodies') pixels[i + 3] = pixels[i] || pixels[i + 1] || pixels[i + 2] ? 255 : 0;
    const stats = statistics[name];
    if (pixels[i + 3]) stats.pixels++;
    stats.red += pixels[i];
    stats.green += pixels[i + 1];
    stats.blue += pixels[i + 2];
  }
}

if (maxReconstructionError > 2) throw new Error('Light layer partition does not reconstruct the source artwork.');
fs.mkdirSync(output, { recursive: true });
const files = {};
for (const name of names) {
  const png = encodePng(width, textures[name]);
  const decoded = decodePng(png);
  if (!decoded.rgba.equals(textures[name])) throw new Error(`Invalid light texture: ${name}`);
  fs.writeFileSync(path.join(output, `${name}.png`), png);
  files[name] = { file: `${name}.png`, sha256: sha256(png), bytes: png.length, ...statistics[name] };
}
const manifest = {
  source: '../nvcode-source.png', sourceSha256: sha256(sourceBytes), width, height,
  composition: 'Source RGB partition: opaque ambient bodies plus independent additive first rim, second rim, atmosphere and authentic junction.',
  blend: { bodies: 'source-over', 'rim-first': 'lighter', 'rim-second': 'lighter', atmosphere: 'lighter', junction: 'lighter' },
  sourceReconstruction: { lightIntensity: 1, background: '#000000', maxRgbError: maxReconstructionError, excluded: 'Exterior background noise with all RGB channels <= 2 only.' },
  junction,
  files,
};
fs.writeFileSync(path.join(output, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Generated five independent NVCode body/light textures; source reconstruction error <= ${maxReconstructionError}/255.`);
