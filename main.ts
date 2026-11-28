// png-squeeze-01: squeeze 1280x720 RGBA screenshots into the smallest PNG, losslessly.
//
// How it works, per instance:
//   1. Decode the input PNG to RGBA.
//   2. Try every legal colour form (palette when <=256 colours, grey/RGB/RGBA,
//      plus a tRNS transparent-key form when all transparent pixels share one
//      colour no opaque pixel uses) and, for each, several per-row filter
//      choices (fixed 0, fixed 4, min-absolute-sum, and a brute per-row choice
//      scored by a small zlib level-4 trial with the preceding 32 KiB as
//      dictionary). The winner is picked by a zlib level-6 trial.
//   3. Encode the winner's filtered bytes with an optimal-parse DEFLATE
//      (zopfli-style): hash-chain match finding with two candidates per
//      position (longest overall, longest within distance 512) plus structural
//      distances (the per-pixel run distance and row-stride multiples, for the
//      vertical repetition screenshots have), then a shortest-path DP, first
//      with fixed costs, then with dynamic Huffman costs from the first pass.
//      The token stream is emitted with adaptive block splitting (a split only
//      where it saves bits), each block fixed or dynamic Huffman, whichever is
//      smaller. A zlib level-9 encode of the same bytes is kept as a fallback
//      and the smaller of the two ships.
// Deterministic: no clock, no randomness, no environment-dependent order.
// Node 22 standard library only; run as `node /bot/main.ts` with
// MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR (defaults /input and /output).
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { deflateSync, inflateSync, constants } from 'node:zlib';
import { join } from 'node:path';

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
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(w, h, ct) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, w);
  new DataView(d.buffer).setUint32(4, h);
  d[8] = 8; d[9] = ct;
  return d;
}
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) { for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0); return; }
  if (type === 2) { for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]); return; }
  if (type === 3) { for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
// Decode a PNG to RGBA (colour types 0, 2, 3, 4, 6, bit depth 8, non-interlaced).
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = null, palette = null, trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), ct: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { width: W, height: H, ct } = header;
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
  const stride = W * ch;
  const raw = inflateSync(Buffer.concat(idat));
  const samples = new Uint8Array(H * stride);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < H; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = samples.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? out[i - ch] : 0;
      const b = y === 0 ? 0 : prev[i];
      const c = y === 0 || i < ch ? 0 : prev[i - ch];
      let v = row[i];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) v += paeth(a, b, c);
      out[i] = v & 0xff;
    }
    prev.set(out);
  }
  const rgba = new Uint8Array(W * H * 4);
  for (let i = 0, s = 0, d = 0; i < W * H; i++, s += ch, d += 4) {
    if (ct === 6) { rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = samples[s + 3]; }
    else if (ct === 2) { rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = 255; }
    else if (ct === 0) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = 255; }
    else if (ct === 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1]; }
    else if (ct === 3) {
      const idx = samples[s] * 3;
      rgba[d] = palette[idx]; rgba[d + 1] = palette[idx + 1]; rgba[d + 2] = palette[idx + 2];
      rgba[d + 3] = trns && samples[s] < trns.length ? trns[samples[s]] : 255;
    }
  }
  return { rgba, width: W, height: H };
}

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(c, 1); }
      else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
// A tRNS transparent key is legal only when every transparent pixel shares one
// colour and no opaque pixel uses that colour; otherwise null (use an alpha form).
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v; else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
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
const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
function paletteOrder(colours, order) {
  const arr = [...colours];
  if (order === 'nn') {
    // Transparent first (by alpha), then opaque by greedy nearest-neighbour in
    // RGB from the most frequent colour.
    const trans = arr.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3] || y.count - x.count);
    const op = arr.filter((c) => c.rgba[3] === 255).sort((x, y) => y.count - x.count);
    const out = [...trans];
    const used = new Set(trans);
    let cur = op[0];
    if (cur) { out.push(cur); used.add(cur); }
    while (out.length < arr.length) {
      let best = null, bestD = Infinity;
      for (const c of op) {
        if (used.has(c)) continue;
        const dr = c.rgba[0] - cur.rgba[0], dg = c.rgba[1] - cur.rgba[1], db = c.rgba[2] - cur.rgba[2];
        const dd = dr * dr + dg * dg + db * db - c.count * 0.001;
        if (dd < bestD) { bestD = dd; best = c; }
      }
      if (!best) break;
      out.push(best); used.add(best); cur = best;
    }
    return out;
  }
  return arr.sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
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
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}
const BRUTE_CONTEXT = 32768;
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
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
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[t][0] = t;
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', [0]], ['luminance', [0, 'minsum', 'brute']], ['nn', [0, 'minsum', 'brute']]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 4, 'minsum', 'brute'] });
  return forms;
}
const chunkBytes = (f) => (f.plte === null ? 0 : 12 + f.plte.length) + (f.trns === null ? 0 : 12 + f.trns.length);
function screen(rgba, W, H) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, W, H, form.bpp, choice);
      const z = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = z.length + chunks;
      if (best === null || bytes < best.bytes) best = { form, choice, data, bytes };
    }
  }
  return best;
}

// ---- optimal-parse DEFLATE (zopfli-style, simplified) ----
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const LEN_MAX = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSymbol(len) {
  if (len === 258) return [285, 0, 0];
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return [257 + lo, LEN_EXTRA[lo], len - LEN_BASE[lo]];
}
function distSymbol(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return [lo, DIST_EXTRA[lo], dist - DIST_BASE[lo]];
}
const FIXED_LIT = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST = new Uint8Array(30).fill(5);

// Huffman lengths via a heap, with frequency scaling to cap at maxBits.
function huffmanLengths(freqs, maxBits) {
  const n = freqs.length;
  const len = new Uint8Array(n);
  const active = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) active.push(i);
  if (active.length === 0) return len;
  if (active.length === 1) { len[active[0]] = 1; return len; }
  let scale = 1;
  for (;;) {
    const nodes = active.map((s) => ({ f: Math.max(1, Math.ceil(freqs[s] / scale)), syms: [s] }));
    while (nodes.length > 1) {
      nodes.sort((a, b) => a.f - b.f);
      const a = nodes.shift(), b = nodes.shift();
      for (const s of a.syms) len[s]++;
      for (const s of b.syms) len[s]++;
      nodes.push({ f: a.f + b.f, syms: a.syms.concat(b.syms) });
    }
    let mx = 0;
    for (const s of active) if (len[s] > mx) mx = len[s];
    if (mx <= maxBits) break;
    len.fill(0);
    scale *= 2;
    if (scale > 1 << 20) break;
  }
  return len;
}
function canonicalCodes(lengths) {
  const n = lengths.length;
  let maxBits = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxBits) maxBits = lengths[i];
  const blCount = new Uint32Array(maxBits + 1);
  for (let i = 0; i < n; i++) if (lengths[i]) blCount[lengths[i]]++;
  const next = new Uint32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) { const l = lengths[i]; if (l) { codes[i] = next[l]; next[l]++; } }
  return { codes, maxBits };
}
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | ((code >> i) & 1); }
  return r;
}
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  writeBits(v, l) { this.acc |= v << this.nbits; this.nbits += l; while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; } }
  writeCode(code, len) { this.writeBits(reverseBits(code, len), len); }
  flush() { if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; } }
  result() { return Uint8Array.from(this.bytes); }
}
class BitCounter {
  constructor() { this.bits = 0; }
  writeBits(v, l) { this.bits += l; }
  writeCode(code, len) { this.bits += len; }
}
function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Match finding, once, reused across DP iterations. Per position it keeps two
// candidates: the longest match overall, and the longest match within distance
// 512 (a short match is often far cheaper than a long far one). It also tries
// structural distances directly: the per-pixel run distance and row-stride
// multiples, which hash chains in hot buckets would otherwise miss.
function findMatches(W, maxChain = 128, niceLen = 128, strides = []) {
  const dv = new DataView(W.buffer, W.byteOffset, W.byteLength);
  const matchLen = (a, b, max) => {
    let l = 0;
    const lim = max - 3;
    while (l < lim && dv.getUint32(a + l, true) === dv.getUint32(b + l, true)) l += 4;
    while (l < max && W[a + l] === W[b + l]) l++;
    return l;
  };
  const n = W.length;
  const HASH_BITS = 17, HASH_SIZE = 1 << HASH_BITS, HASH_MASK = HASH_SIZE - 1;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const bestLen = new Uint16Array(n);
  const bestDist = new Int32Array(n);
  const shortLen = new Uint16Array(n);
  const shortDist = new Int32Array(n);
  const hashAt = (i) => Math.imul(((W[i] << 16) | (W[i + 1] << 8) | W[i + 2]), 2654435761) >>> (32 - HASH_BITS);
  let prevLen = 0, prevDist = 0;
  for (let i = 0; i < n; i++) {
    let bl = 0, bd = 0, sl = 0, sd = 0;
    if (i + 3 <= n) {
      const maxLen = Math.min(258, n - i);
      if (prevLen > 1 && prevDist > 0) {
        // The previous position's match continues with the same distance.
        bl = prevLen - 1; bd = prevDist;
        if (bl > maxLen) bl = maxLen;
        while (bl < maxLen && W[i + bl] === W[i - bd + bl]) bl++;
        if (bd <= 512) { sl = bl; sd = bd; }
      }
      // Chain walk: most recent first (smallest distances first).
      const h = hashAt(i);
      let cand = head[h];
      let chain = 0;
      while (cand >= 0 && chain < maxChain) {
        const dist = i - cand;
        if (dist > 32768) break;
        if (dist !== bd && W[cand + bl] === W[i + bl]) {
          let l = 0;
          while (l < maxLen && W[cand + l] === W[i + l]) l++;
          if (l > bl || (l === bl && dist < bd)) { bl = l; bd = dist; }
        }
        // The short candidate only matters when the long match is far away.
        if (bd > 512 && dist <= 512 && dist !== sd && W[cand + sl] === W[i + sl]) {
          let l = 0;
          while (l < maxLen && W[cand + l] === W[i + l]) l++;
          if (l > sl) { sl = l; sd = dist; }
        }
        if (bl >= 258) break;
        cand = prev[cand];
        chain++;
      }
      // Structural distances: per-pixel run + row strides (vertical repetition).
      for (let si = 0; si < strides.length; si++) {
        const dist = strides[si];
        if (dist > i || dist > 32768) continue;
        const cand = i - dist;
        if (bl < 258 && dist !== bd && W[cand + bl] === W[i + bl]) {
          const l = matchLen(cand, i, maxLen);
          if (l > bl || (l === bl && dist < bd)) { bl = l; bd = dist; }
        }
        if (dist <= 512 && dist !== sd && W[cand + sl] === W[i + sl]) {
          const l = matchLen(cand, i, maxLen);
          if (l > sl) { sl = l; sd = dist; }
        }
      }
      const h2 = hashAt(i);
      prev[i] = head[h2];
      head[h2] = i;
    }
    bestLen[i] = bl; bestDist[i] = bd;
    shortLen[i] = sl; shortDist[i] = sd;
    prevLen = bl; prevDist = bd;
  }
  return { bestLen, bestDist, shortLen, shortDist };
}

// Shortest-path DP over the match candidates, with the given cost tables.
// Lengths are tried at length-code boundaries plus the candidate's full length.
function parseDP(W, bestLen, bestDist, litCost, lenCost, distCost, shortLen = null, shortDist = null) {
  const n = W.length;
  const cost = new Float64Array(n + 1);
  const tokLen = new Uint16Array(n + 1);
  const tokDist = new Int32Array(n + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const lc = ci + litCost[W[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; tokLen[i + 1] = 0; tokDist[i + 1] = 0; }
    const cands = [[bestLen[i], bestDist[i]]];
    if (shortLen && shortLen[i] >= 3 && shortDist[i] !== bestDist[i]) cands.push([shortLen[i], shortDist[i]]);
    for (const [bl, bd] of cands) {
      if (bl < 3) continue;
      const base = ci + distCost[bd];
      let prevL = 0;
      for (let k = 0; k < 30; k++) {
        let l = LEN_MAX[k];
        if (l > bl) l = bl;
        if (l < 3 || l === prevL) continue;
        prevL = l;
        const c = base + lenCost[l];
        if (c < cost[i + l]) { cost[i + l] = c; tokLen[i + l] = l; tokDist[i + l] = bd; }
        if (l === bl) break;
      }
    }
  }
  const toks = [];
  let j = n;
  while (j > 0) {
    const l = tokLen[j];
    if (l === 0) { toks.push({ lit: W[j - 1] }); j -= 1; }
    else { toks.push({ len: l, dist: tokDist[j] }); j -= l; }
  }
  toks.reverse();
  return toks;
}
function costTables(litLens, distLens) {
  const litCost = new Float64Array(288);
  const lenCost = new Float64Array(259);
  const distCost = new Float64Array(32769);
  for (let s = 0; s < 288; s++) litCost[s] = litLens[s] || 15;
  for (let l = 3; l <= 258; l++) { const [sym, eb] = lenSymbol(l); lenCost[l] = (litLens[sym] || 15) + eb; }
  for (let d = 1; d <= 32768; d++) { const [sym, eb] = distSymbol(d); distCost[d] = (distLens[sym] || 15) + eb; }
  return { litCost, lenCost, distCost };
}
function tokenFreqs(toks) {
  const lf = new Uint32Array(288);
  const df = new Uint32Array(30);
  for (const t of toks) {
    if (t.lit !== undefined) lf[t.lit]++;
    else { lf[lenSymbol(t.len)[0]]++; df[distSymbol(t.dist)[0]]++; }
  }
  lf[256]++;
  return { lf, df };
}

// Emit one block of tokens to a sink (BitWriter or BitCounter), fixed or
// dynamic Huffman, whichever is smaller.
function emitBlock(sink, toks, last) {
  const lf = new Uint32Array(288);
  const df = new Uint32Array(30);
  for (const t of toks) {
    if (t.lit !== undefined) lf[t.lit]++;
    else { lf[lenSymbol(t.len)[0]]++; df[distSymbol(t.dist)[0]]++; }
  }
  lf[256]++;
  const hasDist = df.some((x) => x > 0);
  const ll = huffmanLengths(lf, 15);
  let dl = hasDist ? huffmanLengths(df, 15) : new Uint8Array(30);
  if (!hasDist) dl[0] = 1;
  let fixedBits = 3 + FIXED_LIT[256];
  for (const t of toks) {
    if (t.lit !== undefined) fixedBits += FIXED_LIT[t.lit];
    else { const [ls, eb] = lenSymbol(t.len); fixedBits += FIXED_LIT[ls] + eb + 5 + distSymbol(t.dist)[1]; }
  }
  const dynBits = countDynamic(toks, ll, dl);
  sink.writeBits(last ? 1 : 0, 1);
  if (fixedBits <= dynBits) {
    sink.writeBits(1, 2);
    const fc = canonicalCodes(FIXED_LIT);
    const fdc = canonicalCodes(FIXED_DIST);
    for (const t of toks) {
      if (t.lit !== undefined) sink.writeCode(fc.codes[t.lit], FIXED_LIT[t.lit]);
      else {
        const [ls, eb, ev] = lenSymbol(t.len);
        sink.writeCode(fc.codes[ls], FIXED_LIT[ls]);
        if (eb) sink.writeBits(ev, eb);
        const [ds, deb, dev] = distSymbol(t.dist);
        sink.writeCode(fdc.codes[ds], 5);
        if (deb) sink.writeBits(dev, deb);
      }
    }
    sink.writeCode(fc.codes[256], FIXED_LIT[256]);
    return fixedBits;
  }
  let maxLit = 256;
  for (let s = 287; s > 256; s--) if (ll[s]) { maxLit = s; break; }
  let maxDist = 0;
  for (let s = 29; s >= 0; s--) if (dl[s]) { maxDist = s; break; }
  const HLIT = maxLit - 256, HDIST = maxDist;
  const all = [...ll.slice(0, 257 + HLIT), ...dl.slice(0, 1 + HDIST)];
  const seq = [];
  {
    let prevL = -1, run = 0;
    const flush = () => {
      if (prevL === -1) return;
      if (prevL === 0) {
        while (run >= 11) { const take = Math.min(run, 138); seq.push([18, take - 11, 7]); run -= take; }
        if (run >= 3) { seq.push([17, run - 3, 3]); run = 0; }
        while (run > 0) { seq.push([0, 0, 0]); run--; }
      } else {
        seq.push([prevL, 0, 0]); run--;
        while (run >= 3) { const take = Math.min(run, 6); seq.push([16, take - 3, 2]); run -= take; }
        while (run > 0) { seq.push([prevL, 0, 0]); run--; }
      }
    };
    for (const L of all) { if (L === prevL) run++; else { flush(); prevL = L; run = 1; } }
    flush();
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of seq) clFreq[s]++;
  const clLens = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  sink.writeBits(2, 2);
  sink.writeBits(HLIT, 5);
  sink.writeBits(HDIST, 5);
  sink.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) sink.writeBits(clLens[CL_ORDER[k]], 3);
  const clc = canonicalCodes(clLens);
  for (const [s, ev, eb] of seq) { sink.writeCode(clc.codes[s], clLens[s]); if (eb) sink.writeBits(ev, eb); }
  const lc = canonicalCodes(ll);
  const dc = canonicalCodes(dl);
  for (const t of toks) {
    if (t.lit !== undefined) sink.writeCode(lc.codes[t.lit], ll[t.lit]);
    else {
      const [ls, eb, ev] = lenSymbol(t.len);
      sink.writeCode(lc.codes[ls], ll[ls]);
      if (eb) sink.writeBits(ev, eb);
      const [ds, deb, dev] = distSymbol(t.dist);
      sink.writeCode(dc.codes[ds], dl[ds]);
      if (deb) sink.writeBits(dev, deb);
    }
  }
  sink.writeCode(lc.codes[256], ll[256]);
  return dynBits;
}
function countDynamic(toks, ll, dl) {
  let bits = 1 + 2;
  let maxLit = 256;
  for (let s = 287; s > 256; s--) if (ll[s]) { maxLit = s; break; }
  let maxDist = 0;
  for (let s = 29; s >= 0; s--) if (dl[s]) { maxDist = s; break; }
  const HLIT = maxLit - 256, HDIST = maxDist;
  const all = [...ll.slice(0, 257 + HLIT), ...dl.slice(0, 1 + HDIST)];
  const seq = [];
  {
    let prevL = -1, run = 0;
    const flush = () => {
      if (prevL === -1) return;
      if (prevL === 0) {
        while (run >= 11) { const take = Math.min(run, 138); seq.push([18, take - 11, 7]); run -= take; }
        if (run >= 3) { seq.push([17, run - 3, 3]); run = 0; }
        while (run > 0) { seq.push([0, 0, 0]); run--; }
      } else {
        seq.push([prevL, 0, 0]); run--;
        while (run >= 3) { const take = Math.min(run, 6); seq.push([16, take - 3, 2]); run -= take; }
        while (run > 0) { seq.push([prevL, 0, 0]); run--; }
      }
    };
    for (const L of all) { if (L === prevL) run++; else { flush(); prevL = L; run = 1; } }
    flush();
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of seq) clFreq[s]++;
  const clLens = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  bits += 5 + 5 + 4 + hclen * 3;
  for (const [s, ev, eb] of seq) bits += clLens[s] + eb;
  for (const t of toks) {
    if (t.lit !== undefined) bits += ll[t.lit];
    else { const [ls, eb] = lenSymbol(t.len); const [ds, deb] = distSymbol(t.dist); bits += ll[ls] + eb + dl[ds] + deb; }
  }
  bits += ll[256];
  return bits;
}
// Bits of one block if emitted alone: min(fixed, dynamic).
function blockBits(toks) {
  const lf = new Uint32Array(288);
  const df = new Uint32Array(30);
  for (const t of toks) {
    if (t.lit !== undefined) lf[t.lit]++;
    else { lf[lenSymbol(t.len)[0]]++; df[distSymbol(t.dist)[0]]++; }
  }
  lf[256]++;
  const hasDist = df.some((x) => x > 0);
  const ll = huffmanLengths(lf, 15);
  let dl = hasDist ? huffmanLengths(df, 15) : new Uint8Array(30);
  if (!hasDist) dl[0] = 1;
  let fixedBits = 3 + FIXED_LIT[256];
  for (const t of toks) {
    if (t.lit !== undefined) fixedBits += FIXED_LIT[t.lit];
    else { const [ls, eb] = lenSymbol(t.len); fixedBits += FIXED_LIT[ls] + eb + 5 + distSymbol(t.dist)[1]; }
  }
  return Math.min(fixedBits, countDynamic(toks, ll, dl));
}
// Adaptive split: split the token stream at its input-byte midpoint while the
// split saves bits (at most 15 splits).
function splitBlocks(toks) {
  const lens = toks.map((t) => (t.lit !== undefined ? 1 : t.len));
  let ranges = [[0, toks.length]];
  const MAX_SPLITS = 15;
  for (let round = 0; round < MAX_SPLITS; round++) {
    let bestGain = 0, bestRange = -1, bestMid = -1;
    for (let r = 0; r < ranges.length; r++) {
      const [a, b] = ranges[r];
      if (b - a < 2) continue;
      let half = 0;
      for (let k = a; k < b; k++) half += lens[k];
      half /= 2;
      let acc = 0, mid = a;
      while (mid < b - 1 && acc < half) { acc += lens[mid]; mid++; }
      if (mid <= a || mid >= b) continue;
      const whole = blockBits(toks.slice(a, b));
      const gain = whole - (blockBits(toks.slice(a, mid)) + blockBits(toks.slice(mid, b)));
      if (gain > bestGain) { bestGain = gain; bestRange = r; bestMid = mid; }
    }
    if (bestGain <= 0 || bestRange < 0) break;
    const [a, b] = ranges[bestRange];
    ranges.splice(bestRange, 1, [a, bestMid], [bestMid, b]);
  }
  return ranges;
}
function optimalDeflate(data, strides) {
  const n = data.length;
  if (n === 0) return new Uint8Array([0x78, 0x9c, 0x03, 0x00, 0, 0, 0, 1]);
  const { bestLen, bestDist, shortLen, shortDist } = findMatches(data, 128, 128, strides);
  const fc = costTables(FIXED_LIT, FIXED_DIST);
  let toks = parseDP(data, bestLen, bestDist, fc.litCost, fc.lenCost, fc.distCost, shortLen, shortDist);
  const { lf, df } = tokenFreqs(toks);
  const dc = costTables(huffmanLengths(lf, 15), huffmanLengths(df, 15));
  toks = parseDP(data, bestLen, bestDist, dc.litCost, dc.lenCost, dc.distCost, shortLen, shortDist);
  const ranges = splitBlocks(toks);
  const w = new BitWriter();
  ranges.forEach(([a, b], i) => emitBlock(w, toks.slice(a, b), i === ranges.length - 1));
  w.flush();
  const body = w.result();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(body, 2);
  const ad = adler32(data);
  out[2 + body.length] = (ad >>> 24) & 0xff;
  out[2 + body.length + 1] = (ad >>> 16) & 0xff;
  out[2 + body.length + 2] = (ad >>> 8) & 0xff;
  out[2 + body.length + 3] = ad & 0xff;
  return out;
}

function finalEncode(win, W, H) {
  const chunks = chunkBytes(win.form);
  const stride = W * win.form.bpp + 1;
  const strides = [win.form.bpp, stride, 2 * stride, 3 * stride, 4 * stride];
  const z = optimalDeflate(win.data, strides);
  let best = { zlib: z, bytes: z.length + chunks };
  // Fallback: zlib level 9 (two strategies); the smaller of the two ships.
  for (const o of [{ level: 9, memLevel: 9 }, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED }]) {
    const zz = deflateSync(win.data, o);
    if (zz.length + chunks < best.bytes) best = { zlib: zz, bytes: zz.length + chunks };
  }
  const all = [['IHDR', ihdrOf(W, H, win.form.colourType)]];
  if (win.form.plte !== null) all.push(['PLTE', win.form.plte]);
  if (win.form.trns !== null) all.push(['tRNS', win.form.trns]);
  all.push(['IDAT', best.zlib]);
  all.push(['IEND', new Uint8Array(0)]);
  return pngOf(all);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const inPath = join(I, id, 'image.png');
  const outDir = join(O, id);
  mkdirSync(outDir, { recursive: true });
  try {
    const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(inPath)));
    const win = screen(rgba, width, height);
    writeFileSync(join(outDir, 'image.png'), finalEncode(win, width, height));
  } catch (e) {
    // Never leave an instance unanswered: fall back to an exact copy of the
    // input, which is itself a valid PNG of the same image.
    copyFileSync(inPath, join(outDir, 'image.png'));
  }
}
