// png_diff.js - minimal PNG decoder + pixel diff, in pure Node (no deps).
//
// WHY NOT IN THE BROWSER
// ----------------------
// The first version of the pyramid probe sent two base64 PNGs back into the
// page as one Runtime.evaluate expression.  That is fragile: the expression
// grows to megabytes, and a failure there is indistinguishable from "no
// difference".  Decoding the PNGs in Node with zlib (which ships with Node)
// is smaller, deterministic, and keeps the browser out of the measurement.
//
// Supports what Chrome's Page.captureScreenshot produces: 8-bit RGB (type 2)
// and RGBA (type 6), non-interlaced.
'use strict';

const zlib = require('zlib');

function decodePNG(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];
  let palette = null, trns = null;
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.slice(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('unsupported bit depth ' + bitDepth);
  if (interlace !== 0) throw new Error('interlaced PNG unsupported');
  const channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[colorType];
  if (!channels) throw new Error('unsupported colour type ' + colorType);

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = channels;
  const stride = width * bpp;
  const out = Buffer.alloc(height * stride);

  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
  };

  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const line = raw.slice(pos, pos + stride); pos += stride;
    const cur = out.slice(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.slice((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = (prev && x >= bpp) ? prev[x - bpp] : 0;
      let v = line[x];
      switch (filter) {
        case 0: break;
        case 1: v = v + a; break;
        case 2: v = v + b; break;
        case 3: v = v + ((a + b) >> 1); break;
        case 4: v = v + paeth(a, b, c); break;
        default: throw new Error('bad filter ' + filter);
      }
      cur[x] = v & 0xff;
    }
  }

  // Normalise to RGBA so the comparison is channel-independent.
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    let r, g, b, a = 255;
    if (colorType === 6) { r = out[i*4]; g = out[i*4+1]; b = out[i*4+2]; a = out[i*4+3]; }
    else if (colorType === 2) { r = out[i*3]; g = out[i*3+1]; b = out[i*3+2]; }
    else if (colorType === 0) { r = g = b = out[i]; }
    else if (colorType === 4) { r = g = b = out[i*2]; a = out[i*2+1]; }
    else if (colorType === 3) { const p = out[i]; r = palette[p*3]; g = palette[p*3+1]; b = palette[p*3+2]; }
    rgba[i*4] = r; rgba[i*4+1] = g; rgba[i*4+2] = b; rgba[i*4+3] = a;
  }
  return {width, height, rgba};
}

/**
 * Compare two PNG files.
 * @returns {{width,height,totalPx,diffPx,pctDiff,meanDiff,maxDiff}}
 */
function diffPNG(fileA, fileB, threshold = 12) {
  const a = decodePNG(require('fs').readFileSync(fileA));
  const b = decodePNG(require('fs').readFileSync(fileB));
  const w = Math.min(a.width, b.width), h = Math.min(a.height, b.height);
  let diff = 0, sum = 0, maxd = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const d = Math.abs(a.rgba[i] - b.rgba[i])
              + Math.abs(a.rgba[i+1] - b.rgba[i+1])
              + Math.abs(a.rgba[i+2] - b.rgba[i+2]);
      if (d > threshold) diff++;
      sum += d; if (d > maxd) maxd = d;
    }
  }
  const total = w * h;
  return {width: w, height: h, totalPx: total, diffPx: diff,
          pctDiff: 100 * diff / total, meanDiff: sum / total, maxDiff: maxd};
}

module.exports = {decodePNG, diffPNG};
