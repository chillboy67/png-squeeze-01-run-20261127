// Squeeze screenshots into the smallest PNG, 27 November 2026.
// One program answers all 8 instances of a set in a single run (60 s wall).
//
// Pipeline per instance:
//   1. Decode the input PNG to RGBA pixels.
//   2. Analyse the pixels (opaque? grey? distinct colours, at most 256).
//   3. Enumerate the lossless forms (palette by count / by luminance, grey,
//      grey+alpha, RGB, RGBA, with a tRNS key when one transparent value
//      exists) and screen them with zlib level 6, trying the fixed filters,
//      minimum-sum and fewest-pairs per row; the smallest (zlib bytes plus
//      PLTE/tRNS chunk bytes) wins.
//   4. On the winning form only, try brute-force per-row filter choice
//      (each of the five filters weighed by zlib level 4 after the 32 KiB
//      written before it) and keep it when it beats the screened choice.
//   5. Compress the winning filtered data with a from-scratch optimal
//      parsing deflate (hash-chain match finding with structural distances,
//      Pareto-frontier matches, dynamic-programming parse, length-limited
//      Huffman, dynamic blocks; fixed 400 KiB blocks). The hash-chain depth
//      is capped low (64 for at most 256 colours, 32 otherwise) and the
//      dynamic program tries only two lengths per frontier match (its full
//      length and the longest length of the length symbol below it): the
//      full 29-symbol scan timed out on the grading machine (60 s wall for
//      the whole set), this keeps the run near 24 s on one CPU at a small
//      compression cost.
//   6. Keep the optimal deflate's zlib stream, unless plain zlib level 6 is
//      smaller (it never is on these screenshots, but the comparison is
//      free). Write the PNG (IHDR / PLTE / tRNS / IDAT / IEND only).
//
// Deterministic: no clock reads, no randomness, fixed work budgets. The
// program reads /input/<id>/image.png and writes /output/<id>/image.png
// (or MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR when set, for local runs).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------- PNG codec
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = Object.freeze({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 });

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/** Unfilter one row in place: `row` holds the filtered samples, `prev` the row above (or null). */
function unfilterRow(f, row, prev, bpp) {
  if (f === 0) return;
  if (f === 1) {
    for (let x = bpp; x < row.length; x++) row[x] = (row[x] + row[x - bpp]) & 0xff;
  } else if (f === 2) {
    for (let x = 0; x < row.length; x++) row[x] = (row[x] + prev[x]) & 0xff;
  } else if (f === 3) {
    for (let x = 0; x < row.length; x++) {
      const a = x >= bpp ? row[x - bpp] : 0;
      row[x] = (row[x] + ((a + prev[x]) >> 1)) & 0xff;
    }
  } else if (f === 4) {
    for (let x = 0; x < row.length; x++) {
      const a = x >= bpp ? row[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      row[x] = (row[x] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
    }
  }
}

/** Decode a PNG file's bytes to RGBA pixels (width, height, rgba). */
function decodePng(bytes) {
  let off = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte = null;
  let trns = null;
  const idat = [];
  while (off < bytes.length) {
    const len = (bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3];
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      colourType = data[9];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    }
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const rgba = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    unfilterRow(f, row, prev, bpp);
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const s = x * bpp;
      if (colourType === 6) {
        rgba[o] = row[s];
        rgba[o + 1] = row[s + 1];
        rgba[o + 2] = row[s + 2];
        rgba[o + 3] = row[s + 3];
      } else if (colourType === 2) {
        rgba[o] = row[s];
        rgba[o + 1] = row[s + 1];
        rgba[o + 2] = row[s + 2];
        rgba[o + 3] = 255;
      } else if (colourType === 0) {
        rgba[o] = row[s];
        rgba[o + 1] = row[s];
        rgba[o + 2] = row[s];
        rgba[o + 3] = 255;
      } else if (colourType === 4) {
        rgba[o] = row[s];
        rgba[o + 1] = row[s];
        rgba[o + 2] = row[s];
        rgba[o + 3] = row[s + 1];
      } else if (colourType === 3) {
        const idx = row[s];
        rgba[o] = plte[idx * 3];
        rgba[o + 1] = plte[idx * 3 + 1];
        rgba[o + 2] = plte[idx * 3 + 2];
        rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev = row;
  }
  return { width, height, rgba };
}

// ------------------------------------------------------------------- filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let x = 0; x < n; x++) out[x] = (cur[x] - (x >= bpp ? cur[x - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    for (let x = 0; x < n; x++) out[x] = (cur[x] - (prev ? prev[x] : 0)) & 0xff;
  } else if (type === 3) {
    for (let x = 0; x < n; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      out[x] = (cur[x] - ((a + b) >> 1)) & 0xff;
    }
  } else {
    for (let x = 0; x < n; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = x >= bpp && prev ? prev[x - bpp] : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      out[x] = (cur[x] - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
    }
  }
}

/** The minimum-sum heuristic's cost of a filtered row (signed byte sums). */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) s += row[i] < 128 ? row[i] : row[i] - 256;
  return Math.abs(s);
}

// ------------------------------------------------------------------ analysis
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

/** Whether every pixel is opaque, whether every pixel is grey, and the colours when at most 256. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

/** The one fully transparent value the image may key by tRNS instead of an alpha channel. */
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

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

/** The forms an image can be written in: each {colourType, bpp, samples, plte, trns, filters}. */
function formsOf(rgba, analysis = analyse(rgba)) {
  const { opaque, grey, colours } = analysis;
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ------------------------------------------------------------- filter choice
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/**
 * The raw data of an image of `samples`, each row behind its filter byte, by
 * `choice`: a filter type (0-4) for every row, or 'minsum', 'pairs', 'brute'.
 */
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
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
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/**
 * Screen the forms without brute force (one zlib level-6 run a choice) and
 * return the winning form, its best non-brute choice, its filtered data and
 * its weight (zlib bytes plus PLTE/tRNS chunk bytes).
 */
function screenForms(rgba, width, height, analysis) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba, analysis)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      if (choice === 'brute') continue;
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes };
      } else spare = data;
    }
  }
  return best;
}

// ------------------------------------------------------- optimal-parse deflate
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const LEN_MAX = LEN_BASE.map((b, s) => (s === 28 ? 258 : LEN_BASE[s + 1] - 1));
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSym(L) {
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= L) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function distSym(D) {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= D) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Length-limited Huffman code lengths from symbol frequencies (maxBits). */
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) {
    len[0] = 1;
    len[1] = 1;
    return len;
  }
  if (syms.length === 1) {
    len[syms[0]] = 1;
    len[(syms[0] + 1) % n] = 1;
    return len;
  }
  const cap = n + 2 * syms.length + 4;
  const f = new Float64Array(cap);
  const left = new Int32Array(cap);
  const right = new Int32Array(cap);
  for (let i = 0; i < n; i++) f[i] = freq[i];
  const heap = [];
  const push = (id) => {
    heap.push(id);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (f[heap[p]] <= f[heap[i]]) break;
      const t = heap[p];
      heap[p] = heap[i];
      heap[i] = t;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && f[heap[l]] < f[heap[m]]) m = l;
        if (r < heap.length && f[heap[r]] < f[heap[m]]) m = r;
        if (m === i) break;
        const t = heap[m];
        heap[m] = heap[i];
        heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  for (const s of syms) push(s);
  let next = n;
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    f[next] = f[a] + f[b];
    left[next] = a;
    right[next] = b;
    push(next);
    next++;
  }
  const root = heap[0];
  const stack = [[root, 0]];
  let maxLen = 0;
  while (stack.length) {
    const [id, d] = stack.pop();
    if (id < n) {
      len[id] = d;
      if (d > maxLen) maxLen = d;
    } else {
      stack.push([left[id], d + 1]);
      stack.push([right[id], d + 1]);
    }
  }
  if (maxLen > maxBits) {
    // Length-limited code, built to guarantee Kraft <= 1. Start flat at
    // maxBits (Kraft = syms.length / 2^maxBits <= 1), then shorten the most
    // frequent symbols while the Kraft budget allows. Kraft is tracked in
    // units of 2^-maxBits (exact integers).
    const order = syms.slice().sort((a, b) => freq[b] - freq[a] || a - b);
    const budget = 1 << maxBits;
    let kraft = syms.length;
    for (const s of order) len[s] = maxBits;
    for (const s of order) {
      while (len[s] > 1) {
        const inc = 1 << (maxBits - len[s]);
        if (kraft + inc > budget) break;
        kraft += inc;
        len[s]--;
      }
    }
  }
  return len;
}

function canonicalCodes(len) {
  const n = len.length;
  const bl = new Int32Array(16);
  for (let i = 0; i < n; i++) if (len[i] > 0) bl[len[i]]++;
  const next = new Int32Array(16);
  let code = 0;
  for (let b = 1; b <= 15; b++) {
    code = (code + bl[b - 1]) << 1;
    next[b] = code;
  }
  const codes = new Int32Array(n);
  for (let i = 0; i < n; i++) if (len[i] > 0) codes[i] = next[len[i]]++;
  return codes;
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

class BitWriter {
  constructor() {
    this.out = [];
    this.buf = 0;
    this.nbits = 0;
  }
  bits(v, n) {
    if (n === 0) return;
    this.buf |= (v & ((1 << n) - 1)) << this.nbits;
    this.nbits += n;
    while (this.nbits >= 8) {
      this.out.push(this.buf & 0xff);
      this.buf >>>= 8;
      this.nbits -= 8;
    }
  }
  align() {
    if (this.nbits > 0) {
      this.out.push(this.buf & 0xff);
      this.buf = 0;
      this.nbits = 0;
    }
  }
  bytes() {
    return Uint8Array.from(this.out);
  }
}

/**
 * Match finding: for every position, the Pareto frontier of (length,
 * distance) pairs — increasing lengths, each at the smallest distance that
 * reaches it. Structural distances (1, bytes-per-pixel, one row) are tried
 * first, then a hash chain with a quick reject (a candidate differing at the
 * current best length cannot beat it). Returns {fstart, flen, fdist}.
 */
function findFrontier(data, maxChain, stride, bpp) {
  const n = data.length;
  const HASH_BITS = 15;
  const HSIZE = 1 << HASH_BITS;
  const head = new Int32Array(HSIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const u32 = new Uint32Array(data.buffer, data.byteOffset, data.byteLength >> 2);
  const fstart = new Int32Array(n + 1);
  const flen = [];
  const fdist = [];
  const matchLen = (i, cand, maxLen, minLen) => {
    let l = minLen;
    if (((i - cand) & 3) === 0) {
      while (l < maxLen && ((i + l) & 3) !== 0 && data[cand + l] === data[i + l]) l++;
      while (l + 4 <= maxLen && u32[(i + l) >> 2] === u32[(cand + l) >> 2]) l += 4;
    }
    while (l < maxLen && data[cand + l] === data[i + l]) l++;
    return l;
  };
  const structD = [];
  for (const d of [1, bpp, stride]) {
    if (d >= 1 && d <= 32768 && !structD.includes(d)) structD.push(d);
  }
  structD.sort((a, b) => a - b);
  for (let i = 0; i < n; i++) {
    fstart[i] = flen.length;
    if (i + 3 > n) continue;
    const maxLen = Math.min(258, n - i);
    let best = 0;
    for (const d of structD) {
      if (d > i) break;
      const cand = i - d;
      if (data[cand] === data[i] && data[cand + 1] === data[i + 1] && data[cand + 2] === data[i + 2]) {
        if (best >= 3 && i + best < n && data[cand + best] !== data[i + best]) continue;
        const l = matchLen(i, cand, maxLen, 3);
        if (l > best) {
          best = l;
          flen.push(l);
          fdist.push(d);
          if (l >= maxLen) break;
        }
      }
    }
    if (best < 128) {
      const h = ((((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) * 2654435761) >>> 0) >>> (32 - HASH_BITS);
      let cand = head[h];
      let chain = 0;
      while (cand !== -1 && chain++ < maxChain) {
        const d = i - cand;
        if (d > 32768) break;
        if (data[cand] === data[i] && data[cand + 1] === data[i + 1] && data[cand + 2] === data[i + 2]) {
          if (best >= 3 && i + best < n && data[cand + best] !== data[i + best]) {
            cand = prev[cand];
            continue;
          }
          const l = matchLen(i, cand, maxLen, 3);
          if (l > best) {
            best = l;
            flen.push(l);
            fdist.push(d);
            if (l >= maxLen || l >= 128) break;
          }
        }
        cand = prev[cand];
      }
    }
    const h = ((((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) * 2654435761) >>> 0) >>> (32 - HASH_BITS);
    prev[i] = head[h];
    head[h] = i;
  }
  fstart[n] = flen.length;
  return { fstart, flen: Uint16Array.from(flen), fdist: Uint16Array.from(fdist) };
}

/** Symbol frequencies of the greedy parse (longest frontier match at each step). */
function greedyFreq(data, start, end, fr) {
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  let i = start;
  while (i < end) {
    const s = fr.fstart[i];
    const e = fr.fstart[i + 1];
    const L = e > s ? fr.flen[e - 1] : 0;
    if (L >= 3) {
      const D = fr.fdist[e - 1];
      litFreq[257 + lenSym(Math.min(L, end - i))]++;
      distFreq[distSym(D)]++;
      i += Math.min(L, end - i);
    } else {
      litFreq[data[i]]++;
      i++;
    }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

/** The cheapest parse of data[start, end) under the given code lengths (dynamic programming). */
function optimalParse(data, start, end, fr, litLen, distLen) {
  const n = end - start;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const choiceLen = new Int16Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  cost[0] = 0;
  const litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLen[i] === 0 ? Infinity : litLen[i];
  const lenCost = new Float64Array(29);
  for (let s = 0; s < 29; s++) lenCost[s] = litLen[257 + s] === 0 ? Infinity : litLen[257 + s] + LEN_EXTRA[s];
  const distCost = new Float64Array(30);
  for (let s = 0; s < 30; s++) distCost[s] = distLen[s] === 0 ? Infinity : distLen[s] + DIST_EXTRA[s];
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === Infinity) continue;
    const pos = start + i;
    const lc = c + litCost[data[pos]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      choiceLen[i + 1] = 0;
    }
    const fs = fr.fstart[pos];
    const fe = fr.fstart[pos + 1];
    let prevL = 2;
    for (let j = fs; j < fe; j++) {
      const L = fr.flen[j];
      const D = fr.fdist[j];
      if (L < 3) continue;
      const dc = c + distCost[distSym(D)];
      if (dc === Infinity) continue;
      {
        const s = lenSym(L);
        const tryLen = (ss, mm) => {
          if (lenCost[ss] === Infinity || mm <= prevL) return;
          const nc = dc + lenCost[ss];
          if (nc < cost[i + mm]) {
            cost[i + mm] = nc;
            choiceLen[i + mm] = mm;
            choiceDist[i + mm] = D;
          }
        };
        tryLen(s, Math.min(LEN_MAX[s], L));
        if (s > 0) tryLen(s - 1, LEN_MAX[s - 1]);
      }
      prevL = L;
    }
  }
  return { cost: cost[n], choiceLen, choiceDist };
}

/** Symbol frequencies of a finished parse (for rebuilding the code lengths). */
function freqFromParse(data, start, end, choiceLen, choiceDist) {
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  let i = end;
  const seq = [];
  while (i > start) {
    const l = choiceLen[i - start];
    if (l === 0) {
      seq.push(0);
      i--;
    } else {
      seq.push(l);
      i -= l;
    }
  }
  seq.reverse();
  let pos = start;
  for (const l of seq) {
    if (l === 0) {
      litFreq[data[pos]]++;
      pos++;
    } else {
      litFreq[257 + lenSym(l)]++;
      distFreq[distSym(choiceDist[pos + l - start])]++;
      pos += l;
    }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

/** Write one dynamic-Huffman deflate block. */
function writeBlock(w, data, start, end, choice, litLen, distLen, isLast) {
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(distLen.subarray(0, hdist), hlit);
  const seq = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        seq.push([18, take]);
        r -= take;
      }
      if (r >= 3) {
        seq.push([17, r]);
        r = 0;
      }
      while (r > 0) {
        seq.push([0, 1]);
        r--;
      }
    } else {
      seq.push([v, 1]);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        seq.push([16, take]);
        r -= take;
      }
      while (r > 0) {
        seq.push([v, 1]);
        r--;
      }
    }
    i += run;
  }
  const clFreq = new Int32Array(19);
  for (const [s] of seq) clFreq[s]++;
  const clLen = buildLengths(clFreq, 7);
  const clCode = canonicalCodes(clLen);
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[order[hclen - 1]] === 0) hclen--;
  w.bits(isLast ? 1 : 0, 1);
  w.bits(2, 2);
  w.bits(hlit - 257, 5);
  w.bits(hdist - 1, 5);
  w.bits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.bits(clLen[order[k]], 3);
  const emitCl = (sym, extra, nbits) => {
    w.bits(reverseBits(clCode[sym], clLen[sym]), clLen[sym]);
    if (nbits) w.bits(extra, nbits);
  };
  for (const [s, cnt] of seq) {
    if (s === 18) emitCl(18, cnt - 11, 7);
    else if (s === 17) emitCl(17, cnt - 3, 3);
    else if (s === 16) emitCl(16, cnt - 3, 2);
    else emitCl(s, 0, 0);
  }
  let p = end;
  const syms = [];
  while (p > start) {
    const l = choice.choiceLen[p - start];
    if (l === 0) {
      syms.push([data[p - 1], 0, 0]);
      p--;
    } else {
      syms.push([l, choice.choiceDist[p - start], 1]);
      p -= l;
    }
  }
  syms.reverse();
  for (const [a, b, isMatch] of syms) {
    if (!isMatch) {
      w.bits(reverseBits(litCode[a], litLen[a]), litLen[a]);
    } else {
      const L = a;
      const D = b;
      const ls = lenSym(L);
      w.bits(reverseBits(litCode[257 + ls], litLen[257 + ls]), litLen[257 + ls]);
      if (LEN_EXTRA[ls]) w.bits(L - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSym(D);
      w.bits(reverseBits(distCode[ds], distLen[ds]), distLen[ds]);
      if (DIST_EXTRA[ds]) w.bits(D - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.bits(reverseBits(litCode[256], litLen[256]), litLen[256]);
}

/**
 * Compress `data` with the optimal-parsing deflate and return a zlib stream
 * (0x78 0x9C header, deflate blocks, adler32). `maxChain` bounds the hash
 * chain walked per position; `stride` is the filtered row length (filter byte
 * included) and `bpp` the bytes per pixel, for the structural distances.
 */
function deflateOptimal(data, { maxChain = 256, stride, bpp, blockSize = 400000, iterations = 1 } = {}) {
  const n = data.length;
  const fr = findFrontier(data, maxChain, stride, bpp);
  const w = new BitWriter();
  let pos = 0;
  while (pos < n) {
    const end = Math.min(n, pos + blockSize);
    const isLast = end === n;
    const { litFreq, distFreq } = greedyFreq(data, pos, end, fr);
    let litLen = buildLengths(litFreq, 15);
    let distLen = buildLengths(distFreq, 15);
    let choice;
    for (let it = 0; it < iterations; it++) {
      choice = optimalParse(data, pos, end, fr, litLen, distLen);
      const f2 = freqFromParse(data, pos, end, choice.choiceLen, choice.choiceDist);
      litLen = buildLengths(f2.litFreq, 15);
      distLen = buildLengths(f2.distFreq, 15);
    }
    choice = optimalParse(data, pos, end, fr, litLen, distLen);
    writeBlock(w, data, pos, end, choice, litLen, distLen, isLast);
    pos = end;
  }
  w.align();
  const raw = w.bytes();
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(raw, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------------- main
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

function processOne(rgba, width, height) {
  // One analysis pass serves the form enumeration and the deep-chain choice.
  const analysis = analyse(rgba);
  const { colours } = analysis;
  const best = screenForms(rgba, width, height, analysis);
  const form = best.form;
  // Brute-force filter choice on the winning form only; keep it when it
  // beats the screened choice under the same zlib level 6.
  let data = best.data;
  let zlib = best.zlib;
  if (form.filters.includes('brute')) {
    const bruteData = filtered(form.samples, width, height, form.bpp, 'brute');
    const bruteZlib = deflateSync(bruteData, SCREEN);
    if (bruteZlib.length < zlib.length) {
      data = bruteData;
      zlib = new Uint8Array(bruteZlib.buffer, bruteZlib.byteOffset, bruteZlib.length);
    }
  }
  // Optimal deflate; pictures with at most 256 colours are repetitive, so
  // a deep hash chain pays off there. The row stride (filter byte included)
  // and bytes per pixel drive the structural distances.
  const deep = colours !== null;
  const stream = deflateOptimal(data, {
    maxChain: deep ? 64 : 32,
    stride: width * form.bpp + 1,
    bpp: form.bpp,
  });
  const idat = stream.length <= zlib.length ? stream : zlib;
  return pngOfForm(width, height, form, idat);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const out = processOne(rgba, width, height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
