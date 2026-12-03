// These checks describe source changes, not whether a design is good or an
// image URL contains the requested subject. Keep conclusions observational.
const text = value => typeof value === 'string' ? value : '';
const normalizeRequest = value => text(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const isHtml = path => /\.html?$/i.test(path);
const isCss = path => /\.(?:css|scss|sass|less)$/i.test(path);
const unique = values => [...new Set(values)].sort();

function normalizeImageReference(value) {
  return text(value).trim().replace(/&amp;|&#0*38;|&#x0*26;/gi, '&')
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/]+)/i, (_match, scheme, host) => scheme.toLowerCase() + host.toLowerCase());
}

function imageReferences(values) {
  return unique(values.map(normalizeImageReference).filter(Boolean));
}

function attributes(tag) {
  const values = new Map();
  for (const match of tag.matchAll(/\s([a-z_:][-a-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    values.set(match[1].toLowerCase(), match[2] ?? match[3] ?? match[4] ?? '');
  }
  return values;
}

function normalizeCss(source) {
  let outside = '', result = '';
  const flush = () => {
    result += outside.replace(/\s+/g, ' ').replace(/\s*([{}:;,])\s*/g, '$1');
    outside = '';
  };
  for (let index = 0; index < source.length; index++) {
    const character = source[index];
    if (character === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2);
      index = end < 0 ? source.length : end + 1;
      outside += ' ';
    } else if (character === '"' || character === "'") {
      flush();
      result += character;
      for (index++; index < source.length; index++) {
        result += source[index];
        if (source[index] === '\\' && index + 1 < source.length) result += source[++index];
        else if (source[index] === character) break;
      }
    } else outside += character;
  }
  flush();
  return result.trim();
}

function primaryBody(source) {
  // A prior manual insertion can leave an empty document before the real page.
  // Repairing that prefix alone must not count as a visual redesign.
  const openings = [...source.matchAll(/<body\b[^>]*>/gi)];
  if (!openings.length) return source;
  const last = openings.at(-1);
  const start = last.index;
  const close = /<\/body\s*>/gi;
  close.lastIndex = start + last[0].length;
  const ending = close.exec(source);
  return source.slice(start, ending ? ending.index + ending[0].length : source.length);
}

function imageCssRefs(source) {
  const refs = [];
  for (const declaration of source.matchAll(/(?:^|[;{])\s*(?:background(?:-image)?|border-image(?:-source)?|list-style(?:-image)?|content)\s*:\s*([^;}]+)/gi)) {
    for (const match of declaration[1].matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi)) {
      const reference = (match[1] ?? match[2] ?? match[3] ?? '').trim();
      if (reference) refs.push(reference);
    }
  }
  return refs;
}

function inspect(path, value) {
  const source = text(value).replace(/\r\n?/g, '\n');
  if (isCss(path)) return { source, styles: normalizeCss(source), layout: '', images: imageReferences(imageCssRefs(source)) };
  const markup = source.replace(/<!--[\s\S]*?-->/g, '').replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '');
  const styles = [...markup.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)].map(match => normalizeCss(match[1]));
  const links = [];
  for (const match of markup.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = attributes(match[0]);
    if (/\bstylesheet\b/i.test(attrs.get('rel') || '')) links.push(attrs.get('href') || '');
  }
  const body = primaryBody(markup).replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '');
  const layout = [], inline = [], images = [];
  for (const match of body.matchAll(/<\/?([a-z][a-z0-9:-]*)\b[^>]*>/gi)) {
    const tag = match[0], name = match[1].toLowerCase();
    if (tag.startsWith('</')) { layout.push('/' + name); continue; }
    const attrs = attributes(tag), visual = [];
    for (const key of ['class', 'id', 'style', 'width', 'height', 'align']) {
      let value = attrs.get(key);
      if (value == null || !value.trim()) continue;
      if (key === 'class') value = value.trim().split(/\s+/).sort().join(' ');
      if (key === 'style') { value = normalizeCss(value); inline.push(value); }
      visual.push(key + '=' + value.trim());
    }
    layout.push(name + (visual.length ? '[' + visual.join('|') + ']' : ''));
    if (name === 'img') {
      if (attrs.get('src')?.trim()) images.push(attrs.get('src'));
      const srcset = attrs.get('srcset');
      if (srcset?.trim()) {
        if (/^\s*data:/i.test(srcset)) images.push(srcset.trim());
        else images.push(...srcset.split(',').map(candidate => candidate.trim().split(/\s+/)[0]));
      }
    }
  }
  const css = styles.concat(inline).join('\n');
  images.push(...imageCssRefs(css));
  // Duplicating an existing document tail can repeat its exact stylesheet and
  // image URLs. Those repetitions are not evidence of a redesigned page.
  return { source, styles: JSON.stringify([unique(styles), unique(inline), unique(links)]), layout: layout.join('\n'), images: imageReferences(images) };
}

function difference(before, after) {
  const counts = new Map();
  for (const item of before) counts.set(item, (counts.get(item) || 0) + 1);
  const extra = [];
  for (const item of after) {
    if (counts.get(item)) counts.set(item, counts.get(item) - 1);
    else extra.push(item);
  }
  return extra;
}

function evidence(path, before, after) {
  const previous = inspect(path, before), current = inspect(path, after);
  return {
    path, before: previous, after: current,
    addedImages: difference(previous.images, current.images),
    removedImages: difference(current.images, previous.images),
    stylesChanged: previous.styles !== current.styles,
    layoutChanged: isHtml(path) && previous.layout !== current.layout,
  };
}

export function describeEditEvidence(filePath, before, after) {
  const path = text(filePath), original = text(before), updated = text(after);
  const basic = `${path}: caracteres ${original.length} → ${updated.length}; contenido ${original === updated ? 'sin cambios' : 'modificado'}.`;
  if (!isHtml(path) && !isCss(path)) return basic;
  const result = evidence(path, original, updated);
  const images = result.addedImages.length || result.removedImages.length
    ? `Imágenes/fuentes: ${result.addedImages.length} nuevas, ${result.removedImages.length} retiradas.`
    : `Imágenes/fuentes: sin cambios (${result.after.images.length} referencias).`;
  return `${basic} CSS/estilos: ${result.stylesChanged ? 'modificados' : 'sin cambios'}. ${images}${isHtml(path) ? ` Estructura visual del body: ${result.layoutChanged ? 'modificada' : 'sin cambios'}.` : ''}`;
}

function positiveMatch(request, pattern) {
  for (const match of request.matchAll(pattern)) {
    const preceding = request.slice(Math.max(0, match.index - 70), match.index);
    if (/(?:\bno|\bsin|\bwithout|\bdon't|\bdo not|\bnever|\bevita)\s+(?:(?:me|lo|la|los|las|quiero|que|debes|deberias|please|any|new|nuevas?|mas)\s+){0,5}$/.test(preceding)) continue;
    return true;
  }
  return false;
}

function requestedSignals(userRequest) {
  const request = normalizeRequest(userRequest);
  const optional = '(?:(?:me|el|la|los|las|un|una|unos|unas|mi|su|todo|toda|completamente|the|some|one|two|several|new|nuevos?|nuevas?|mas|more|varias|varios|gpu|product)\\s+){0,5}';
  const images = positiveMatch(request, new RegExp('\\b(?:agrega(?:r|s|n)?|agregues|anade|anadir|anadas|incluye|incluir|incluyas|mete(?:r|s)?|metas|pon|poner|pongas|inserta(?:r)?|insertes|add|include|insert)\\s+' + optional + '(?:imgs?|imagen(?:es)?|images?|fotos?|photos?)\\b', 'g'));
  const visualWords = '(?:diseno|design|estilos?|styles?|apariencia|appearance|interfaz|ui|layout|look|css)';
  const design = positiveMatch(request, new RegExp('\\b(?:mejora(?:r|s)?|mejores|modifica(?:r|s)?|modifiques|cambia(?:r|s)?|cambies|actualiza(?:r|s)?|actualices|improve|modify|change|update)\\s+' + optional + visualWords + '\\b', 'g'))
    || positiveMatch(request, /\b(?:redisena(?:r|s)?|redisenes|redesign)\b/g);
  return { images, design };
}

export function assessRequestedEdits(userRequest, changes = []) {
  // Combine a turn's repeated edits to one path against its original contents.
  const files = new Map();
  for (const change of Array.isArray(changes) ? changes : []) {
    if (!change || typeof change.path !== 'string' || (!isHtml(change.path) && !isCss(change.path))) continue;
    const path = change.path.replace(/\\/g, '/');
    const key = /^[a-z]:\//i.test(path) ? path.toLowerCase() : path;
    const entry = files.get(key);
    if (entry) entry.after = text(change.after);
    else files.set(key, { path: change.path, before: text(change.before), after: text(change.after) });
  }
  const results = [...files.values()].map(change => evidence(change.path, change.before, change.after));
  const signals = requestedSignals(userRequest), missing = [];
  if (results.length) {
    const imageSourcesBefore = imageReferences(results.flatMap(result => result.before.images));
    const imageSourcesAfter = imageReferences(results.flatMap(result => result.after.images));
    if (signals.images && !difference(imageSourcesBefore, imageSourcesAfter).length) missing.push('No hay imágenes nuevas ni cambios en sus fuentes.');
    if (signals.design && !results.some(result => result.after.source.trim() && (result.stylesChanged || result.layoutChanged))) missing.push('El estilo visual sigue igual.');
  }
  const summary = [...files.values()].map(change => describeEditEvidence(change.path, change.before, change.after)).join('\n');
  return { missing, summary };
}
