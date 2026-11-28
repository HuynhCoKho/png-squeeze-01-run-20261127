import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants as zc, deflateSync, inflateSync } from 'node:zlib';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(bytes, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function readStoredRgbaPng(bytes) {
  if (bytes.length < 33 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('invalid PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let sawHeader = false;
  const idat = [];
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = view.getUint32(at);
    if (length > 0x7fffffff || at + 12 + length > bytes.length) throw new Error('truncated PNG chunk');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      if (length !== 13 || sawHeader) throw new Error('invalid IHDR');
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      if (data[8] !== 8 || data[9] !== 6 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) {
        throw new Error('expected 8-bit, non-interlaced RGBA PNG');
      }
      sawHeader = true;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + length;
  }
  if (!sawHeader || width !== 1280 || height !== 720 || idat.length === 0) throw new Error('unexpected screenshot dimensions or chunks');
  const stride = width * 4;
  const expected = height * (stride + 1);
  const compressed = idat.length === 1 ? idat[0] : Buffer.concat(idat);
  const raw = inflateSync(compressed, { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('unexpected inflated image size');
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const source = y * (stride + 1);
    if (raw[source] !== 0) throw new Error('input rows must be unfiltered');
    rgba.set(raw.subarray(source + 1, source + 1 + stride), y * stride);
  }
  return { width, height, rgba };
}

function pixelKey(r, g, b, a) {
  return ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
}

function makeRepresentations(rgba, width, height) {
  const pixels = width * height;
  let grey = true;
  let opaque = true;
  const counts = new Map();
  let palettePossible = true;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (palettePossible) {
      const key = pixelKey(r, g, b, a);
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (counts.size > 256) {
        counts.clear();
        palettePossible = false;
      }
    }
  }

  if (grey) {
    const channels = opaque ? 1 : 2;
    const samples = new Uint8Array(pixels * channels);
    for (let src = 0, dst = 0; src < rgba.length; src += 4, dst += channels) {
      samples[dst] = rgba[src];
      if (channels === 2) samples[dst + 1] = rgba[src + 3];
    }
    return [{ name: channels === 1 ? 'gray' : 'gray-alpha', colorType: channels === 1 ? 0 : 4, bpp: channels, samples }];
  }

  if (palettePossible) {
    const first = [...counts.keys()];
    const byFrequency = first.slice().sort((a, b) => counts.get(b) - counts.get(a));
    const orders = [first];
    if (byFrequency.some((key, i) => key !== first[i])) orders.push(byFrequency);
    return orders.map((keys, orderIndex) => {
      const indexByKey = new Map();
      const palette = new Uint8Array(keys.length * 3);
      const alpha = new Uint8Array(keys.length);
      let lastTransparent = -1;
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        indexByKey.set(key, i);
        palette[i * 3] = key >>> 24;
        palette[i * 3 + 1] = (key >>> 16) & 255;
        palette[i * 3 + 2] = (key >>> 8) & 255;
        alpha[i] = key & 255;
        if (alpha[i] !== 255) lastTransparent = i;
      }
      const samples = new Uint8Array(pixels);
      for (let src = 0, dst = 0; src < rgba.length; src += 4, dst++) {
        samples[dst] = indexByKey.get(pixelKey(rgba[src], rgba[src + 1], rgba[src + 2], rgba[src + 3]));
      }
      return {
        name: orderIndex === 0 ? 'palette-first-seen' : 'palette-frequency',
        colorType: 3,
        bpp: 1,
        samples,
        palette,
        transparency: lastTransparent < 0 ? null : alpha.subarray(0, lastTransparent + 1),
      };
    });
  }

  const channels = opaque ? 3 : 4;
  const samples = new Uint8Array(pixels * channels);
  if (channels === 4) samples.set(rgba);
  else {
    for (let src = 0, dst = 0; src < rgba.length; src += 4, dst += 3) {
      samples[dst] = rgba[src];
      samples[dst + 1] = rgba[src + 1];
      samples[dst + 2] = rgba[src + 2];
    }
  }
  return [{ name: channels === 3 ? 'rgb' : 'rgba', colorType: channels === 3 ? 2 : 6, bpp: channels, samples }];
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function filterImage(samples, width, height, bpp) {
  const stride = width * bpp;
  const rowBytes = stride + 1;
  const total = height * rowBytes;
  const fixed = Array.from({ length: 5 }, () => new Uint8Array(total));
  const adaptive = new Uint8Array(total);
  const trial = new Uint8Array(stride);
  const bestRow = new Uint8Array(stride);

  for (let y = 0; y < height; y++) {
    const source = y * stride;
    const base = y * rowBytes;
    const bestTarget = bestRow;
    let bestScore = Infinity;
    let bestType = 0;
    for (let type = 0; type < 5; type++) {
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const current = samples[source + i];
        const left = i >= bpp ? samples[source + i - bpp] : 0;
        const up = y > 0 ? samples[source - stride + i] : 0;
        const upLeft = y > 0 && i >= bpp ? samples[source - stride + i - bpp] : 0;
        let predictor = 0;
        if (type === 1) predictor = left;
        else if (type === 2) predictor = up;
        else if (type === 3) predictor = (left + up) >>> 1;
        else if (type === 4) predictor = paeth(left, up, upLeft);
        const value = (current - predictor) & 255;
        trial[i] = value;
        score += value < 128 ? value : 256 - value;
      }
      const target = fixed[type];
      target[base] = type;
      target.set(trial, base + 1);
      if (score < bestScore) {
        bestScore = score;
        bestType = type;
        bestTarget.set(trial);
      }
    }
    adaptive[base] = bestType;
    adaptive.set(bestTarget, base + 1);
  }
  fixed.push(adaptive);
  return fixed;
}

function makeChunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(name, 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function makePng(width, height, representation, compressed) {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;
  header[9] = representation.colorType;
  const chunks = [makeChunk('IHDR', header)];
  if (representation.palette) chunks.push(makeChunk('PLTE', representation.palette));
  if (representation.transparency) chunks.push(makeChunk('tRNS', representation.transparency));
  chunks.push(makeChunk('IDAT', compressed), makeChunk('IEND', new Uint8Array(0)));
  const size = SIGNATURE.length + chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(size);
  out.set(SIGNATURE);
  let offset = SIGNATURE.length;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function compressRepresentation(rep, width, height) {
  const filtered = filterImage(rep.samples, width, height, rep.bpp);
  let bestRaw = filtered[0];
  let bestCompressed = deflateSync(bestRaw, { level: 9, memLevel: 9, strategy: zc.Z_DEFAULT_STRATEGY });
  for (let i = 1; i < filtered.length; i++) {
    const compressed = deflateSync(filtered[i], { level: 9, memLevel: 9, strategy: zc.Z_DEFAULT_STRATEGY });
    if (compressed.length < bestCompressed.length) {
      bestRaw = filtered[i];
      bestCompressed = compressed;
    }
  }
  for (const strategy of [zc.Z_FILTERED, zc.Z_RLE, zc.Z_FIXED]) {
    const compressed = deflateSync(bestRaw, { level: 9, memLevel: 9, strategy });
    if (compressed.length < bestCompressed.length) bestCompressed = compressed;
  }
  return makePng(width, height, rep, bestCompressed);
}

for (const id of readdirSync(INPUT).sort()) {
  const inputPath = join(INPUT, id, 'image.png');
  const image = readStoredRgbaPng(new Uint8Array(readFileSync(inputPath)));
  let best = null;
  for (const rep of makeRepresentations(image.rgba, image.width, image.height)) {
    const candidate = compressRepresentation(rep, image.width, image.height);
    if (best === null || candidate.length < best.length) best = candidate;
  }
  const outputDir = join(OUTPUT, id);
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, 'image.png'), best);
}
