// Minimal PNG reader and writer for the asset pipeline.
//
// The pipeline needs two things the platform does not provide: a way to look
// at the pixels of a raster mark, and a way to write the result back. Only the
// subset the archives use is supported — 8-bit non-interlaced greyscale,
// greyscale+alpha, palette, truecolour and truecolour+alpha. Anything else is
// reported as unsupported and the file is copied unchanged.
import { deflateSync, inflateSync, crc32 } from 'node:zlib';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function chunks(buffer) {
  const out = [];
  let offset = 8;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    out.push({ type, data });
    offset += 12 + length;
  }
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function unfilter(raw, width, height, bpp) {
  const stride = width * bpp;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const target = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? target[x - bpp] : 0;
      const up = y > 0 ? out[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= bpp ? out[(y - 1) * stride + x - bpp] : 0;
      const value = line[x];
      let result;
      if (filter === 0) result = value;
      else if (filter === 1) result = value + left;
      else if (filter === 2) result = value + up;
      else if (filter === 3) result = value + ((left + up) >> 1);
      else if (filter === 4) result = value + paeth(left, up, upLeft);
      else throw new Error(`unsupported PNG filter ${filter}`);
      target[x] = result & 0xff;
    }
  }
  return out;
}

/** Decode to straight (non-premultiplied) RGBA. Returns null when unsupported. */
export function decodePng(buffer) {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(SIGNATURE)) return null;
  let header = null, palette = null, transparency = null;
  const idat = [];
  for (const chunk of chunks(buffer)) {
    if (chunk.type === 'IHDR') header = chunk.data;
    else if (chunk.type === 'PLTE') palette = chunk.data;
    else if (chunk.type === 'tRNS') transparency = chunk.data;
    else if (chunk.type === 'IDAT') idat.push(chunk.data);
    else if (chunk.type === 'IEND') break;
  }
  if (!header) return null;
  const width = header.readUInt32BE(0), height = header.readUInt32BE(4);
  const bitDepth = header[8], colorType = header[9], interlace = header[12];
  if (bitDepth !== 8 || interlace !== 0 || !CHANNELS[colorType]) return null;
  const bpp = CHANNELS[colorType];
  let pixels;
  try {
    pixels = unfilter(inflateSync(Buffer.concat(idat)), width, height, bpp);
  } catch {
    return null;
  }
  const rgba = Buffer.alloc(width * height * 4);
  for (let index = 0; index < width * height; index++) {
    const source = index * bpp, target = index * 4;
    if (colorType === 6) {
      rgba[target] = pixels[source]; rgba[target + 1] = pixels[source + 1]; rgba[target + 2] = pixels[source + 2]; rgba[target + 3] = pixels[source + 3];
    } else if (colorType === 2) {
      rgba[target] = pixels[source]; rgba[target + 1] = pixels[source + 1]; rgba[target + 2] = pixels[source + 2]; rgba[target + 3] = 255;
    } else if (colorType === 0) {
      rgba[target] = rgba[target + 1] = rgba[target + 2] = pixels[source]; rgba[target + 3] = 255;
    } else if (colorType === 4) {
      rgba[target] = rgba[target + 1] = rgba[target + 2] = pixels[source]; rgba[target + 3] = pixels[source + 1];
    } else {
      const entry = pixels[source] * 3;
      if (!palette || entry + 2 >= palette.length) return null;
      rgba[target] = palette[entry]; rgba[target + 1] = palette[entry + 1]; rgba[target + 2] = palette[entry + 2];
      rgba[target + 3] = transparency && pixels[source] < transparency.length ? transparency[pixels[source]] : 255;
    }
  }
  return { width, height, data: rgba };
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

/** Encode straight RGBA with an adaptive per-row filter. */
export function encodePng({ width, height, data }) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  const candidates = [0, 1, 2, 4].map(filter => ({ filter, line: Buffer.alloc(stride), cost: 0 }));
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    let best = null;
    for (const candidate of candidates) {
      let cost = 0;
      for (let x = 0; x < stride; x++) {
        const left = x >= 4 ? row[x - 4] : 0;
        const up = y > 0 ? data[(y - 1) * stride + x] : 0;
        const upLeft = y > 0 && x >= 4 ? data[(y - 1) * stride + x - 4] : 0;
        let value = row[x];
        if (candidate.filter === 1) value = row[x] - left;
        else if (candidate.filter === 2) value = row[x] - up;
        else if (candidate.filter === 4) value = row[x] - paeth(left, up, upLeft);
        candidate.line[x] = value & 0xff;
        cost += candidate.line[x] < 128 ? candidate.line[x] : 256 - candidate.line[x];
      }
      candidate.cost = cost;
      if (!best || cost < best.cost) best = candidate;
    }
    raw[y * (stride + 1)] = best.filter;
    best.line.copy(raw, y * (stride + 1) + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 6; header[10] = 0; header[11] = 0; header[12] = 0;
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Share of pixels whose alpha is below `threshold` (default: mostly see-through). */
export function transparentShare(image, threshold = 128) {
  let count = 0;
  for (let index = 3; index < image.data.length; index += 4) if (image.data[index] < threshold) count++;
  return count / (image.width * image.height);
}

/** Share of pixels that are actually drawn. A file that draws almost nothing is not a mark. */
export function opaqueShare(image, threshold = 128) {
  let count = 0;
  for (let index = 3; index < image.data.length; index += 4) if (image.data[index] >= threshold) count++;
  return count / (image.width * image.height);
}

/** The colour that covers most of the border, and how much of the border it covers. */
export function borderColour(image, quantise = 16) {
  const { width, height, data } = image;
  const counts = new Map();
  const sample = (x, y) => {
    const offset = (y * width + x) * 4;
    if (data[offset + 3] === 0) return;
    const key = [data[offset], data[offset + 1], data[offset + 2]].map(value => Math.round(value / quantise) * quantise).join(',');
    counts.set(key, (counts.get(key) || 0) + 1);
  };
  for (let x = 0; x < width; x++) { sample(x, 0); sample(x, height - 1); }
  for (let y = 0; y < height; y++) { sample(0, y); sample(width - 1, y); }
  let best = null;
  for (const [key, count] of counts) if (!best || count > best.count) best = { key, count };
  const total = 2 * (width + height);
  if (!best) return null;
  return { colour: best.key.split(',').map(Number), share: best.count / total };
}

/**
 * Remove the flat background that touches the border, leaving the mark itself
 * untouched: only pixels connected to the edge and close to the border colour
 * are cleared, so a shape inside the mark survives. A one-pixel feather keeps
 * the edge from looking cut out.
 */
export function clearBackground(image, { tolerance = 28, lowAlpha = 24 } = {}) {
  const { width, height, data } = image;
  const total = width * height;
  const border = borderColour(image);
  if (!border || border.share < 0.2) return 0;
  const [br, bg, bb] = border.colour;
  // Only a neutral "paper" background is cleared. A coloured plate is part of
  // how a mark is presented, and removing it could leave light lettering with
  // nothing behind it.
  if (Math.max(br, bg, bb) - Math.min(br, bg, bb) > 48) return 0;
  const near = index => {
    const offset = index * 4;
    const alpha = data[offset + 3];
    if (alpha <= lowAlpha) return true;
    return (
      Math.abs(data[offset] - br) <= tolerance &&
      Math.abs(data[offset + 1] - bg) <= tolerance &&
      Math.abs(data[offset + 2] - bb) <= tolerance
    );
  };
  const cleared = new Uint8Array(total);
  const queue = [];
  const push = index => {
    if (cleared[index] || !near(index)) return;
    cleared[index] = 1;
    queue.push(index);
  };
  for (let x = 0; x < width; x++) { push(x); push((height - 1) * width + x); }
  for (let y = 0; y < height; y++) { push(y * width); push(y * width + width - 1); }
  while (queue.length) {
    const index = queue.pop();
    const x = index % width, y = (index - x) / width;
    if (x > 0) push(index - 1);
    if (x < width - 1) push(index + 1);
    if (y > 0) push(index - width);
    if (y < height - 1) push(index + width);
  }
  let removed = 0;
  for (let index = 0; index < total; index++) {
    if (!cleared[index]) continue;
    data[index * 4 + 3] = 0;
    removed++;
  }
  if (!removed) return 0;
  // Feather: a pixel next to the cleared area that is close to the background
  // fades out instead of leaving a halo.
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      if (cleared[index]) continue;
      const offset = index * 4;
      if (data[offset + 3] === 0) continue;
      const neighbour =
        (x > 0 && cleared[index - 1]) || (x < width - 1 && cleared[index + 1]) ||
        (y > 0 && cleared[index - width]) || (y < height - 1 && cleared[index + width]);
      if (!neighbour) continue;
      const distance = Math.max(Math.abs(data[offset] - br), Math.abs(data[offset + 1] - bg), Math.abs(data[offset + 2] - bb));
      if (distance > tolerance * 2) continue;
      const alpha = Math.round(255 * (distance / (tolerance * 2)));
      data[offset + 3] = Math.max(0, Math.min(255, alpha));
    }
  }
  return removed;
}
