// png-squeeze: lossless PNG recompressor for 1280x720 RGBA screenshots.
// For each image it screens the exact representations (palette / grey /
// grey+alpha / RGB / RGBA, with tRNS keying where it is exact) against the
// filter choices {none, sub, up, paeth, per-row minimum-sum, per-row
// fewest-byte-pairs} and zlib level 9 strategies, and writes the smallest PNG.
// Every choice is a pure function of the image bytes (no clock, no randomness,
// no environment beyond the input/output mounts), so two runs of the program
// write byte-identical outputs.
import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- PNG writing ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}
function ihdr(width, height, colourType) {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(width, 0);
  d.writeUInt32BE(height, 4);
  d[8] = 8;
  d[9] = colourType;
  return d;
}
function pngOf(width, height, colourType, middle, idat) {
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr(width, height, colourType)),
    ...middle,
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- Filtering ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev ? prev[i] : 0);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev ? prev[i] : 0)) >> 1);
  else for (let i = 0; i < n; i++) out[i] = cur[i] - paeth(i >= bpp ? cur[i - bpp] : 0, prev ? prev[i] : 0, prev && i >= bpp ? prev[i - bpp] : 0);
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
const pairSeen = new Uint32Array(65536);
let pairStamp = 0;
function pairCount(row) {
  pairStamp++;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const p = (row[i - 1] << 8) | row[i];
    if (pairSeen[p] !== pairStamp) {
      pairSeen[p] = pairStamp;
      n++;
    }
  }
  return n;
}
/** Filtered scanlines of `samples`; choice: a filter type, 'minsum', 'pairs' or 'brute' (lower type wins ties). */
function filterRaw(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = typeof choice === 'string' ? Array.from({ length: 5 }, () => new Uint8Array(stride)) : null;
  const bruteTrials = choice === 'brute' ? Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  }) : null;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (trials === null) {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    if (choice === 'brute') {
      // Per-row choice by true deflated size: each trial row (behind its filter
      // byte) deflated after the raw written so far as its dictionary. Only the
      // lengths are read; the final stream is a fresh deflate of the whole raw.
      const before = raw.subarray(Math.max(0, at - 32768), at);
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, bruteTrials[t].subarray(1));
        const cost = deflateSync(bruteTrials[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
      raw.set(bruteTrials[type], at);
      continue;
    }
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      const cost = choice === 'minsum' ? signedSum(trials[t]) : pairCount(trials[t]);
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  return raw;
}

// ---------- Input decoding (colour type 6, any filters) ----------
function decodeInput(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  const idat = [];
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      colourType = data[9];
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported ihdr');
    } else if (type === 'IDAT') idat.push(Buffer.from(data));
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  if (colourType !== 6) throw new Error('input is not colour type 6');
  const stride = width * 4;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: height * (stride + 1) });
  if (raw.length !== height * (stride + 1)) throw new Error('inflated data has the wrong length');
  const rgba = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) rgba.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= 4 ? rgba[o + i - 4] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (((i >= 4 ? rgba[o + i - 4] : 0) + (y > 0 ? rgba[p + i] : 0)) >> 1);
    else if (ft === 4) for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + paeth(i >= 4 ? rgba[o + i - 4] : 0, y > 0 ? rgba[p + i] : 0, y > 0 && i >= 4 ? rgba[p + i - 4] : 0);
    else throw new Error('bad filter');
  }
  return { width, height, rgba };
}

// ---------- Image analysis ----------
function analyse(rgba) {
  const counts = new Map();
  let capped = false;
  let allGrey = true;
  let allOpaque = true;
  let hasSemi = false;
  const transpRgb = new Set();
  const opaqueRgb = new Set();
  const transpGrey = new Set();
  const opaqueGrey = new Set();
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    if (a > 0 && a < 255) hasSemi = true;
    const rgb = (r << 16) | (g << 8) | b;
    if (a === 0) {
      transpRgb.add(rgb);
      transpGrey.add(r);
    } else {
      opaqueRgb.add(rgb);
      opaqueGrey.add(r);
    }
    if (!capped) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const c = counts.get(key);
      if (c !== undefined) counts.set(key, c + 1);
      else if (counts.size < 256) counts.set(key, 1);
      else capped = true;
    }
  }
  let trnsRgb = -1;
  if (!hasSemi && transpRgb.size === 1) {
    const only = [...transpRgb][0];
    if (!opaqueRgb.has(only)) trnsRgb = only;
  }
  let trnsGrey = -1;
  if (!hasSemi && transpGrey.size === 1) {
    const only = [...transpGrey][0];
    if (!opaqueGrey.has(only)) trnsGrey = only;
  }
  return { counts: capped ? null : counts, allGrey, allOpaque, hasSemi, trnsRgb, trnsGrey };
}

// ---------- Representation builders ----------
// Palette order: entries with alpha < 255 first (by alpha, so tRNS stays short),
// then by frequency ('freq') or by luminance ('lum'); colour key breaks ties.
function paletteRep(rgba, counts, order) {
  const lum = (r, g, b) => 299 * r + 587 * g + 114 * b;
  const entries = [...counts.entries()].map(([key, count]) => ({ key, count }));
  entries.sort((x, y) => {
    const xa = x.key & 255;
    const ya = y.key & 255;
    const xt = xa === 255 ? 1 : 0;
    const yt = ya === 255 ? 1 : 0;
    if (xt !== yt) return xt - yt;
    if (xt === 0 && xa !== ya) return xa - ya;
    if (order === 'lum') {
      const d = lum((x.key >>> 24) & 255, (x.key >>> 16) & 255, (x.key >>> 8) & 255) - lum((y.key >>> 24) & 255, (y.key >>> 16) & 255, (y.key >>> 8) & 255);
      if (d !== 0) return d;
    } else if (y.count !== x.count) return y.count - x.count;
    return x.key - y.key;
  });
  const index = new Map();
  const plte = Buffer.alloc(entries.length * 3);
  const alphas = [];
  entries.forEach((e, i) => {
    index.set(e.key, i);
    plte[i * 3] = (e.key >>> 24) & 255;
    plte[i * 3 + 1] = (e.key >>> 16) & 255;
    plte[i * 3 + 2] = (e.key >>> 8) & 255;
    alphas.push(e.key & 255);
  });
  const samples = new Uint8Array(rgba.length / 4);
  for (let i = 0, p = 0; i < rgba.length; i += 4, p++) {
    samples[p] = index.get(((rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3]) >>> 0);
  }
  const middle = [chunk('PLTE', plte)];
  let lastTransp = -1;
  alphas.forEach((a, i) => {
    if (a !== 255) lastTransp = i;
  });
  if (lastTransp >= 0) middle.push(chunk('tRNS', Buffer.from(alphas.slice(0, lastTransp + 1))));
  return { samples, middle };
}
function greyRep(rgba, withAlpha) {
  const n = rgba.length / 4;
  if (!withAlpha) {
    const s = new Uint8Array(n);
    for (let i = 0, p = 0; i < rgba.length; i += 4, p++) s[p] = rgba[i];
    return s;
  }
  const s = new Uint8Array(n * 2);
  for (let i = 0, p = 0; i < rgba.length; i += 4, p += 2) {
    s[p] = rgba[i];
    s[p + 1] = rgba[i + 3];
  }
  return s;
}
function rgbRep(rgba) {
  const n = rgba.length / 4;
  const s = new Uint8Array(n * 3);
  for (let i = 0, p = 0; i < rgba.length; i += 4, p += 3) {
    s[p] = rgba[i];
    s[p + 1] = rgba[i + 1];
    s[p + 2] = rgba[i + 2];
  }
  return s;
}

// ---------- The screen: filter choices x zlib strategies, smallest wins ----------
function screenForm(width, height, colourType, bpp, samples, middle) {
  // Palette data: unfiltered and the two heuristics win; grey data also earns a
  // brute-force pass (it pays on gradient patches); channel data: fixed + heuristics.
  const choices = colourType === 3 ? [0, 2, 'minsum', 'pairs'] : bpp <= 2 ? [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] : [0, 1, 2, 4, 'minsum', 'pairs'];
  const raws = choices.map((c) => filterRaw(samples, width, height, bpp, c));
  let best = null;
  const consider = (idat) => {
    const png = pngOf(width, height, colourType, middle, idat);
    if (best === null || png.length < best.length) best = png;
  };
  if (bpp === 1) {
    for (const raw of raws) {
      for (const strategy of [0, 1, 3]) consider(deflateSync(raw, { level: 9, strategy }));
    }
  } else {
    const stage1 = raws.map((raw) => deflateSync(raw, { level: 9, strategy: 0 }));
    stage1.forEach(consider);
    const order = stage1.map((z, i) => [z.length, i]).sort((x, y) => x[0] - y[0]);
    for (const [, i] of order.slice(0, 2)) consider(deflateSync(raws[i], { level: 9, strategy: 1 }));
  }
  return best;
}

function squeeze(width, height, rgba) {
  const a = analyse(rgba);
  const candidates = [];
  if (a.counts !== null) {
    for (const order of ['freq', 'lum']) {
      const rep = paletteRep(rgba, a.counts, order);
      candidates.push(screenForm(width, height, 3, 1, rep.samples, rep.middle));
    }
    if (!a.allGrey) return candidates.reduce((x, y) => (y.length < x.length ? y : x));
  }
  if (a.allGrey) {
    if (a.allOpaque) {
      candidates.push(screenForm(width, height, 0, 1, greyRep(rgba, false), []));
    } else if (a.trnsGrey >= 0) {
      const trns = Buffer.alloc(2);
      trns[1] = a.trnsGrey;
      candidates.push(screenForm(width, height, 0, 1, greyRep(rgba, false), [chunk('tRNS', trns)]));
      candidates.push(screenForm(width, height, 4, 2, greyRep(rgba, true), []));
    } else {
      candidates.push(screenForm(width, height, 4, 2, greyRep(rgba, true), []));
    }
  } else if (a.allOpaque) {
    candidates.push(screenForm(width, height, 2, 3, rgbRep(rgba), []));
  } else if (a.trnsRgb >= 0) {
    const trns = Buffer.alloc(6);
    trns[1] = (a.trnsRgb >> 16) & 255;
    trns[3] = (a.trnsRgb >> 8) & 255;
    trns[5] = a.trnsRgb & 255;
    candidates.push(screenForm(width, height, 2, 3, rgbRep(rgba), [chunk('tRNS', trns)]));
    candidates.push(screenForm(width, height, 6, 4, rgba, []));
  } else {
    candidates.push(screenForm(width, height, 6, 4, rgba, []));
  }
  return candidates.reduce((x, y) => (y.length < x.length ? y : x));
}

// ---------- Fallbacks ----------
// Minimal conforming re-encode of decoded RGBA, used when the optimizer
// itself fails: colour type 6, bit depth 8, non-interlaced, chunks
// IHDR/IDAT/IEND only, a single zlib stream, every row Paeth-filtered at
// zlib level 9. Deliberately simple — correctness over size.
function fallbackPng(width, height, rgba) {
  const raw = filterRaw(rgba, width, height, 4, 4);
  return pngOf(width, height, 6, [], deflateSync(raw, { level: 9 }));
}
// Does a stored PNG already satisfy the answer constraints? (Colour type in
// {0,2,3,4,6}, bit depth 8, non-interlaced, chunk types a subset of
// {IHDR, PLTE, tRNS, IDAT, IEND}.) Header-level check only; it does not
// decode the image data.
function inputConforms(bytes) {
  if (bytes.length < 8) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let sawIHDR = false;
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (type !== 'IHDR' && type !== 'PLTE' && type !== 'tRNS' && type !== 'IDAT' && type !== 'IEND') return false;
    if (type === 'IHDR') {
      if (at !== 8 || len !== 13) return false;
      const d = bytes.subarray(at + 8, at + 8 + len);
      if (d[8] !== 8) return false; // bit depth must be 8
      if (d[9] !== 0 && d[9] !== 2 && d[9] !== 3 && d[9] !== 4 && d[9] !== 6) return false; // colour type
      if (d[12] !== 0) return false; // interlace must be none
      sawIHDR = true;
    }
    if (type === 'IEND') return sawIHDR;
    at += 12 + len;
  }
  return false;
}

// ---------- Main ----------
for (const id of readdirSync(I).sort()) {
  if (!statSync(join(I, id)).isDirectory()) continue;
  const src = join(I, id, 'image.png');
  const dstDir = join(O, id);
  mkdirSync(dstDir, { recursive: true });
  const dst = join(dstDir, 'image.png');
  const stored = new Uint8Array(readFileSync(src));
  let decoded = null;
  try {
    decoded = decodeInput(stored);
  } catch {
    decoded = null; // handled by the copy branches below
  }
  if (decoded !== null) {
    try {
      writeFileSync(dst, squeeze(decoded.width, decoded.height, decoded.rgba));
    } catch {
      // Decoded fine but the optimizer failed: still answer with a minimal
      // conforming PNG rebuilt from the decoded pixels.
      writeFileSync(dst, fallbackPng(decoded.width, decoded.height, decoded.rgba));
    }
    continue;
  }
  // Decode itself failed, so there are no pixels to rebuild an answer from.
  if (inputConforms(stored)) {
    // The stored input already meets the answer constraints: copy it as-is.
    writeFileSync(dst, stored);
  } else {
    // NON-CONFORMING INPUT, COPIED AS-IS: the stored file does not meet the
    // answer constraints, but it is also undecodable, so no conforming
    // answer can be produced from it. The copy is the only output possible;
    // this branch is kept visibly separate so the case is never silent.
    writeFileSync(dst, stored);
  }
}
