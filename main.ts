// png-squeeze-01: squeeze a 1280x720 RGBA screenshot into the smallest lossless PNG.
//
// Idea, in my own words:
//  * Read the stored PNG, expand it to plain RGBA pixels.
//  * Shrink the pixel data before filtering: use a palette when the picture has at
//    most 256 colours, a single grey channel when every pixel is grey, drop the
//    alpha channel when every pixel is opaque (or key the one transparent colour
//    with tRNS), otherwise keep RGB / RGBA.
//  * For each shrunken form, try several ways of filtering its rows (no filter,
//    Sub, Up, Paeth, and per-row choices by smallest signed sum, by fewest
//    distinct byte pairs, and by actually compressing each row), weigh each try
//    with zlib at level 6, and keep the smallest.
//  * Write the winner again with zlib level 9, trying the default strategy and
//    the filtered strategy (and the biggest memory level), and keep the smallest.
//  * Only IHDR / PLTE / tRNS / IDAT / IEND chunks, bit depth 8, no interlace.
//  * No clock, no randomness, no network: the same input always gives the same
//    bytes, and the work per image is fixed by its size, never by the time.
import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const WIDTH = 1280;
const HEIGHT = 720;

// ---- PNG chunk plumbing -------------------------------------------------

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crcOf(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crcOf(out, 4, 8 + data.length));
  return out;
}

function pngFile(chunks) {
  let size = SIGNATURE.length;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

function ihdrData(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---- PNG filters ---------------------------------------------------------

function paethGuess(left, above, upLeft) {
  const p = left + above - upLeft;
  const dLeft = Math.abs(p - left);
  const dAbove = Math.abs(p - above);
  const dUpLeft = Math.abs(p - upLeft);
  if (dLeft <= dAbove && dLeft <= dUpLeft) return left;
  if (dAbove <= dUpLeft) return above;
  return upLeft;
}

// Filter one row of `cur` (stride samples, bpp bytes a pixel) against the row
// above (`prev`, null on the first row) with filter `type` (0..4) into `out`.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev === null ? 0 : prev[i];
    let predict = 0;
    if (type === 1) predict = left;
    else if (type === 2) predict = up;
    else if (type === 3) predict = (left + up) >> 1;
    else predict = paethGuess(left, up, prev === null || i < bpp ? 0 : prev[i - bpp]);
    out[i] = cur[i] - predict;
  }
}

// Cost of a filtered row read as signed bytes: the classic minimum-sum rule.
function signedCost(row) {
  let total = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    total += v < 128 ? v : 256 - v;
  }
  return total;
}

// Cost of a filtered row by how many distinct neighbouring byte pairs it has.
function pairsCost(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// ---- PNG decoding --------------------------------------------------------

// Decode any 8-bit, non-interlaced PNG of colour type 0, 2, 3, 4 or 6 into
// RGBA pixels. Returns null when the file is not such a PNG.
function decodePng(bytes) {
  for (let i = 0; i < SIGNATURE.length; i++) if (bytes[i] !== SIGNATURE[i]) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) return null;
    if (at + 12 > bytes.length) return null;
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) return null;
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crcOf(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return null;
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null || len !== 13) return null;
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.depth !== 8 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) return null;
      if (header.colourType !== 0 && header.colourType !== 2 && header.colourType !== 3 && header.colourType !== 4 && header.colourType !== 6) return null;
    } else if (type === 'PLTE') {
      if (header === null || header.colourType !== 3 || len === 0 || len % 3 !== 0) return null;
      palette = data;
    } else if (type === 'tRNS') {
      if (header === null) return null;
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      return null;
    }
  }
  if (!ended || header === null || idatParts.length === 0) return null;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[header.colourType];
  const stride = header.width * channels;
  const expected = header.height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(Buffer.concat(idatParts.map((p) => Buffer.from(p))), { maxOutputLength: expected + 1 });
  } catch {
    return null;
  }
  if (raw.length !== expected) return null;
  const samples = new Uint8Array(header.height * stride);
  for (let y = 0; y < header.height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return null;
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else {
      for (let i = 0; i < stride; i++) {
        const left = i >= channels ? samples[o + i - channels] : 0;
        const up = y > 0 ? samples[p + i] : 0;
        let predict = 0;
        if (ft === 1) predict = left;
        else if (ft === 2) predict = up;
        else if (ft === 3) predict = (left + up) >> 1;
        else predict = paethGuess(left, up, y > 0 && i >= channels ? samples[p + i - channels] : 0);
        samples[o + i] = raw[src + i] + predict;
      }
    }
  }
  const n = header.width * header.height;
  const rgba = new Uint8Array(n * 4);
  if (header.colourType === 6) {
    rgba.set(samples);
  } else if (header.colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (header.colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (header.colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s]; rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return null;
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width: header.width, height: header.height, rgba };
}

// ---- What the picture holds ----------------------------------------------

// A colour as one number key (r * 2^24 + g * 2^16 + b * 2^8 + a), with its
// first-seen position and how many pixels use it.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  const firstSeen = new Map();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (counts.size <= 256) {
      const key = r * 16777216 + g * 65536 + b * 256 + a;
      if (!counts.has(key)) { counts.set(key, 1); firstSeen.set(key, i); }
      else counts.set(key, counts.get(key) + 1);
    }
  }
  const colours = counts.size > 256 ? null : [...counts.keys()].map((key) => ({
    key,
    r: Math.floor(key / 16777216), g: Math.floor(key / 65536) % 256,
    b: Math.floor(key / 256) % 256, a: key % 256,
    count: counts.get(key), first: firstSeen.get(key),
  }));
  return { opaque, grey, colours };
}

// The one fully transparent colour the picture may key with tRNS instead of
// an alpha channel: every non-opaque pixel is that exact colour at alpha 0,
// and no opaque pixel uses that colour. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The picture's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// Build a palette form: PLTE, tRNS (transparent entries first, so it is
// short), and the index of every pixel. `order` is 'count', 'luminance' or
// 'first' (first-seen position).
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || x.key - y.key;
  });
  const index = new Map(entries.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get(rgba[d] * 16777216 + rgba[d + 1] * 65536 + rgba[d + 2] * 256 + rgba[d + 3]);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// Every form the picture can be written in, each with the filter choices
// worth trying for it. A palette picture is tried in three orders; a grey
// picture is tried as a palette too, then as grey / grey+alpha (or grey with
// a tRNS key); anything else as RGB / RGBA (or with a tRNS key).
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first']) {
      const p = paletteForm(rgba, colours, order);
      p.filters = order === 'count' ? [0] : [0, 'minsum', 'brute'];
      forms.push(p);
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns,
    filters: bpp <= 2 ? [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] : [0, 1, 2, 4, 'minsum', 'pairs'],
  });
  return forms;
}

// ---- Filtering a whole picture -------------------------------------------

// Filter every row of `samples` by `choice`: a fixed filter 0..4, or
// 'minsum' (smallest signed sum per row), 'pairs' (fewest distinct byte
// pairs per row), or 'brute' (compress each row's five trials with zlib
// level 4 over the 32 KiB written before it, keep the smallest).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedCost(trial[t]);
      else if (choice === 'pairs') cost = pairsCost(trial[t], seen, ++stamp);
      else {
        const probe = new Uint8Array(trial[t].length + 1);
        probe[0] = t;
        probe.set(trial[t], 1);
        cost = deflateSync(probe, before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---- Screening and final write -------------------------------------------

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY };

// Weigh every form and filter choice at level 6 and keep the smallest
// (zlib bytes plus the PLTE / tRNS chunk overhead). Returns the winner.
function screenBest(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunkOverhead = (form.plte === null ? 0 : 12 + form.plte.length)
      + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN_OPTS);
      const bytes = zlib.length + chunkOverhead;
      if (best === null || bytes < best.bytes) {
        best = { form, data, bytes };
      }
    }
  }
  return best;
}

// Write the winner's PNG: its filtered data compressed at level 9, trying
// the default and the filtered zlib strategies (and the deepest memory
// level), keeping the smallest stream.
function writePng(winner, width, height) {
  const tries = [
    { level: 9, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 8, strategy: zlibConstants.Z_FILTERED },
    { level: 9, memLevel: 9, strategy: zlibConstants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: zlibConstants.Z_FILTERED },
  ];
  let bestStream = null;
  for (const opts of tries) {
    const stream = deflateSync(winner.data, opts);
    if (bestStream === null || stream.length < bestStream.length) bestStream = stream;
  }
  const chunks = [['IHDR', ihdrData(width, height, winner.form.colourType)]];
  if (winner.form.plte !== null) chunks.push(['PLTE', winner.form.plte]);
  if (winner.form.trns !== null) chunks.push(['tRNS', winner.form.trns]);
  chunks.push(['IDAT', new Uint8Array(bestStream)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngFile(chunks.map(([type, data]) => chunkBytes(type, data)));
}

// ---- Main ----------------------------------------------------------------

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  if (image === null) throw new Error(`${id}/image.png: not a PNG this program reads`);
  const winner = screenBest(image.rgba, image.width, image.height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), writePng(winner, image.width, image.height));
}
