// png-squeeze-tiny — a lossless PNG re-encoder for make.fun's
// "Squeeze screenshots into the smallest PNG, 27 November 2026" ($100).
//
// Why this beats the house baseline (fixed-paeth 1.0.0: every row Paeth,
// always RGBA, zlib level 9):
//   1. Colour-type reduction. A flat screenshot holds at most 256 colours,
//      so it becomes a palette PNG (1 byte/pixel); a grey one becomes grey
//      or grey+alpha (1-2 bytes/pixel); an opaque rich one becomes RGB
//      (3 bytes/pixel). The baseline spends 4 bytes/pixel on every shot.
//   2. Candidate search, then keep the smallest file. For each image several
//      encodings are tried and the smallest total file wins:
//        - palette in two orders: most-frequent-first, and value order (a
//          grey ramp for grey shots, so neighbouring pixels get close
//          indices and the filters below work); grey / grey+alpha for grey
//          shots; RGB for opaque rich shots; RGBA otherwise;
//        - five filterings per encoding: per-row adaptive (best of the five
//          PNG filters by sum of absolute filtered bytes), and fixed None,
//          Paeth, Up and Sub. Flat shots usually win with None (deflate's
//          LZ77 matches raw repeated colours best); gradients win with Up;
//          text wins with Paeth or Sub. One fixed filter for the whole set,
//          as the baseline does, loses badly on half the themes.
//   3. zlib level 9 with memLevel 9, the strongest the Node runtime offers,
//      tried with both the default strategy and Z_FILTERED (filtered data
//      often compresses a little smaller under Z_FILTERED; raw None-filtered
//      data does not, so both are tried and the smaller kept).
// Everything is deterministic: fixed work, no clock, no randomness and no
// environment-dependent choices, so two runs write identical bytes.
// Only Node's built-ins are used; nothing is installed or read from outside
// the repository, /input, /output and /tmp.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// --- CRC-32 (PNG's ISO 3309) -----------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// --- PNG chunk helpers -------------------------------------------------------
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdr(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  d[10] = 0; // compression
  d[11] = 0; // filter method
  d[12] = 0; // no interlace
  return d;
}

// --- PNG decoding (the contest's input is a stored RGBA PNG) ----------------
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilter(f: number, src: Uint8Array, dst: Uint8Array, prev: Uint8Array | null): void {
  const bpp = 4;
  const n = src.length;
  if (f === 0) {
    dst.set(src);
  } else if (f === 1) {
    for (let i = 0; i < n; i++) dst[i] = (src[i] + (i >= bpp ? dst[i - bpp] : 0)) & 255;
  } else if (f === 2) {
    for (let i = 0; i < n; i++) dst[i] = (src[i] + (prev ? prev[i] : 0)) & 255;
  } else if (f === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? dst[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      dst[i] = (src[i] + ((a + b) >> 1)) & 255;
    }
  } else if (f === 4) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? dst[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      const c = i >= bpp && prev ? prev[i - bpp] : 0;
      dst[i] = (src[i] + paeth(a, b, c)) & 255;
    }
  } else {
    throw new Error(`unknown PNG filter ${f}`);
  }
}

function decodePng(buf: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  if (buf.length < 8 || buf[0] !== 137 || buf[1] !== 80 || buf[2] !== 78 || buf[3] !== 71) {
    throw new Error('not a PNG file');
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colourType = 0;
  const idatParts: Uint8Array[] = [];
  let idatLen = 0;
  while (off + 8 <= buf.length) {
    const len = buf[off] * 16777216 + buf[off + 1] * 65536 + buf[off + 2] * 256 + buf[off + 3];
    const type = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = v.getUint32(0);
      height = v.getUint32(4);
      depth = data[8];
      colourType = data[9];
    } else if (type === 'IDAT') {
      idatParts.push(data);
      idatLen += len;
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (depth !== 8 || colourType !== 6) {
    throw new Error(`input is not an 8-bit RGBA PNG (depth ${depth}, colour type ${colourType})`);
  }
  const idat = new Uint8Array(idatLen);
  let at = 0;
  for (const p of idatParts) {
    idat.set(p, at);
    at += p.length;
  }
  const raw = inflateSync(idat);
  const stride = width * 4;
  const rgba = new Uint8Array(height * stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[p++];
    const row = rgba.subarray(y * stride, (y + 1) * stride);
    const src = raw.subarray(p, p + stride);
    p += stride;
    unfilter(f, src, row, y > 0 ? rgba.subarray((y - 1) * stride, y * stride) : null);
  }
  return { width, height, rgba };
}

// --- Filtering ----------------------------------------------------------------
function abs8(d: number): number {
  const v = d & 255;
  return v < 128 ? v : 256 - v;
}

function writeFilter(out: Uint8Array, off: number, row: Uint8Array, prev: Uint8Array | null, bpp: number, f: number): void {
  const n = row.length;
  if (f === 0) {
    out.set(row, off);
  } else if (f === 1) {
    for (let i = 0; i < n; i++) out[off + i] = (row[i] - (i >= bpp ? row[i - bpp] : 0)) & 255;
  } else if (f === 2) {
    for (let i = 0; i < n; i++) out[off + i] = (row[i] - (prev ? prev[i] : 0)) & 255;
  } else if (f === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      out[off + i] = (row[i] - ((a + b) >> 1)) & 255;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      const c = i >= bpp && prev ? prev[i - bpp] : 0;
      out[off + i] = (row[i] - paeth(a, b, c)) & 255;
    }
  }
}

// Filter every row of `samples` (rowLen = width * bpp). `mode` is 'adaptive'
// (best of the five filters per row, by sum of absolute filtered bytes) or a
// fixed filter number 0-4 applied to every row.
function filterAll(samples: Uint8Array, width: number, height: number, bpp: number, mode: string | number): Uint8Array {
  const rowLen = width * bpp;
  const out = new Uint8Array(height * (rowLen + 1));
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * rowLen, (y + 1) * rowLen);
    const prev = y > 0 ? samples.subarray((y - 1) * rowLen, y * rowLen) : null;
    const o = y * (rowLen + 1);
    let f = 4;
    if (mode === 'adaptive') {
      let same = prev !== null;
      if (same) {
        for (let j = 0; j < rowLen; j++) {
          if (row[j] !== (prev as Uint8Array)[j]) {
            same = false;
            break;
          }
        }
      }
      if (same) {
        f = 2; // identical to the row above: Up filters to all zeros
      } else {
        const cost = [0, 0, 0, 0, 0];
        for (let j = 0; j < rowLen; j++) {
          const x = row[j];
          const a = j >= bpp ? row[j - bpp] : 0;
          const b = prev ? prev[j] : 0;
          const c = j >= bpp && prev ? prev[j - bpp] : 0;
          cost[0] += abs8(x);
          cost[1] += abs8(x - a);
          cost[2] += abs8(x - b);
          cost[3] += abs8(x - ((a + b) >> 1));
          cost[4] += abs8(x - paeth(a, b, c));
        }
        let best = 0;
        for (let k = 1; k < 5; k++) if (cost[k] < cost[best]) best = k;
        f = best;
      }
    } else {
      f = mode as number;
    }
    out[o] = f;
    writeFilter(out, o + 1, row, prev, bpp, f);
  }
  return out;
}

// --- Encoding -----------------------------------------------------------------
type Candidate = {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
};

function keyOf(r: number, g: number, b: number, a: number): number {
  return r * 16777216 + g * 65536 + b * 256 + a;
}

function paletteCandidate(rgba: Uint8Array, width: number, height: number, entries: [number, number][]): Candidate {
  const indexOf = new Map<number, number>();
  const plte = new Uint8Array(entries.length * 3);
  const alphas = new Uint8Array(entries.length);
  for (let idx = 0; idx < entries.length; idx++) {
    const key = entries[idx][0];
    indexOf.set(key, idx);
    plte[idx * 3] = Math.floor(key / 16777216) % 256;
    plte[idx * 3 + 1] = Math.floor(key / 65536) % 256;
    plte[idx * 3 + 2] = Math.floor(key / 256) % 256;
    alphas[idx] = key % 256;
  }
  const samples = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < rgba.length; i += 4, p++) {
    samples[p] = indexOf.get(keyOf(rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3])) as number;
  }
  let needsTrns = false;
  for (let i = 0; i < alphas.length; i++) if (alphas[i] !== 255) needsTrns = true;
  return { colourType: 3, bpp: 1, samples, plte, trns: needsTrns ? alphas : null };
}

function encodePng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  // Scan once: distinct colours (capped at 257), opacity, greyness.
  const counts = new Map<number, number>();
  let paletteOk = true;
  let allOpaque = true;
  let allGrey = true;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    if (paletteOk) {
      const key = keyOf(r, g, b, a);
      const c = counts.get(key);
      if (c === undefined) {
        if (counts.size >= 256) paletteOk = false;
        else counts.set(key, 1);
      } else {
        counts.set(key, c + 1);
      }
    }
  }

  const candidates: Candidate[] = [];
  if (paletteOk) {
    const byFreq = [...counts.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0]);
    const byValue = [...counts.entries()].sort((x, y) => x[0] - y[0]);
    candidates.push(paletteCandidate(rgba, width, height, byFreq));
    candidates.push(paletteCandidate(rgba, width, height, byValue));
  }
  if (allGrey) {
    if (allOpaque) {
      const samples = new Uint8Array(width * height);
      for (let i = 0, p = 0; i < rgba.length; i += 4, p++) samples[p] = rgba[i];
      candidates.push({ colourType: 0, bpp: 1, samples, plte: null, trns: null });
    } else {
      const samples = new Uint8Array(width * height * 2);
      for (let i = 0, p = 0; i < rgba.length; i += 4, p += 2) {
        samples[p] = rgba[i];
        samples[p + 1] = rgba[i + 3];
      }
      candidates.push({ colourType: 4, bpp: 2, samples, plte: null, trns: null });
    }
  } else if (allOpaque) {
    const samples = new Uint8Array(width * height * 3);
    for (let i = 0, p = 0; i < rgba.length; i += 4, p += 3) {
      samples[p] = rgba[i];
      samples[p + 1] = rgba[i + 1];
      samples[p + 2] = rgba[i + 2];
    }
    candidates.push({ colourType: 2, bpp: 3, samples, plte: null, trns: null });
  } else {
    candidates.push({ colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null });
  }

  // Try five filterings per candidate, each with zlib's default strategy and
  // (for filtered data) Z_FILTERED; keep the smallest total file.
  const strategies: (string | number)[] = ['adaptive', 0, 4, 2, 1];
  let bestTotal = Infinity;
  let best: { cand: Candidate; z: Uint8Array } | null = null;
  for (const cand of candidates) {
    const overhead = 8 + 25 + (cand.plte ? 12 + cand.plte.length : 0) + (cand.trns ? 12 + cand.trns.length : 0) + 12 + 12;
    for (const s of strategies) {
      const filtered = filterAll(cand.samples, width, height, cand.bpp, s);
      const trials = [deflateSync(filtered, { level: 9, memLevel: 9 })];
      if (s !== 0) trials.push(deflateSync(filtered, { level: 9, memLevel: 9, strategy: zlibConstants.Z_FILTERED }));
      for (const z of trials) {
        const total = overhead + z.length;
        if (total < bestTotal) {
          bestTotal = total;
          best = { cand, z };
        }
      }
    }
  }
  const chosen = best as { cand: Candidate; z: Uint8Array };

  const parts: Uint8Array[] = [chunk('IHDR', ihdr(width, height, chosen.cand.colourType))];
  if (chosen.cand.plte) parts.push(chunk('PLTE', chosen.cand.plte));
  if (chosen.cand.trns) parts.push(chunk('tRNS', chosen.cand.trns));
  parts.push(chunk('IDAT', chosen.z));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 8;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// --- Main: one run answers every instance in /input ---------------------------
for (const id of readdirSync(INPUT).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), encodePng(image.rgba, image.width, image.height));
}
