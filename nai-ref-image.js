'use strict';
// NAI 精准参考图（V4.5）只接受 1024x1536 / 1536x1024 / 1472x1472 三种画布，
// 其他尺寸会被站点直接拒掉（"Error encoding v4 director references"）。
// 这里不引第三方图像库，只处理最常见的 PNG 参考图：解码 → 等比缩放居中贴到
// 最近画布（黑底）→ 重新编码。JPEG/WebP 原样返回，不硬改。

const zlib = require('zlib');

const V45_CANVASES = [
  { width: 1024, height: 1536 },
  { width: 1536, height: 1024 },
  { width: 1472, height: 1472 }
];

function pngChunks(buffer) {
  const chunks = [];
  let offset = 8;

  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    const dataStart = offset + 8;

    if (dataStart + length + 4 > buffer.length) break;

    chunks.push({ type, data: buffer.slice(dataStart, dataStart + length) });
    offset = dataStart + length + 4;
  }

  return chunks;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// 只解码 8 位 PNG（RGB / RGBA / 灰度），其它位深直接放弃
function decodePng(buffer) {
  if (!buffer || buffer.length < 24) return null;
  if (buffer.readUInt32BE(0) !== 0x89504e47) return null;

  const chunks = pngChunks(buffer);
  const ihdr = chunks.find((c) => c.type === 'IHDR');

  if (!ihdr || ihdr.data.length < 13) return null;

  const width = ihdr.data.readUInt32BE(0);
  const height = ihdr.data.readUInt32BE(4);
  const bitDepth = ihdr.data[8];
  const colorType = ihdr.data[9];
  const interlace = ihdr.data[12];

  if (!width || !height || bitDepth !== 8 || interlace !== 0) return null;

  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];

  if (!channels) return null;

  const compressed = Buffer.concat(chunks.filter((c) => c.type === 'IDAT').map((c) => c.data));
  let raw = null;

  try {
    raw = zlib.inflateSync(compressed);
  } catch (e) {
    return null;
  }

  const stride = width * channels;
  const out = Buffer.alloc(width * height * 4);

  if (raw.length < (stride + 1) * height) return null;

  const prev = Buffer.alloc(stride);
  const line = Buffer.alloc(stride);
  let pos = 0;

  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos];
    pos += 1;

    for (let x = 0; x < stride; x += 1) {
      const rawByte = raw[pos + x];
      const left = x >= channels ? line[x - channels] : 0;
      const up = prev[x];
      const upLeft = x >= channels ? prev[x - channels] : 0;
      let value = rawByte;

      if (filter === 1) value = (rawByte + left) & 0xff;
      else if (filter === 2) value = (rawByte + up) & 0xff;
      else if (filter === 3) value = (rawByte + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) value = (rawByte + paeth(left, up, upLeft)) & 0xff;

      line[x] = value;
    }

    for (let x = 0; x < width; x += 1) {
      const base = x * channels;
      const target = (y * width + x) * 4;
      const r = channels >= 3 ? line[base] : line[base];
      const g = channels >= 3 ? line[base + 1] : line[base];
      const b = channels >= 3 ? line[base + 2] : line[base];
      const a = channels === 4 ? line[base + 3]
        : (channels === 2 ? line[base + 1] : 255);

      // 透明像素铺成黑底，参考图编码器把透明当内容
      const alpha = a / 255;
      out[target] = Math.round(r * alpha);
      out[target + 1] = Math.round(g * alpha);
      out[target + 2] = Math.round(b * alpha);
      out[target + 3] = 255;
    }

    line.copy(prev);
    pos += stride;
  }

  return { width, height, rgba: out };
}

function crc32(buffer) {
  let crc = 0xffffffff;

  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let k = 0; k < 8; k += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }

  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])), 0);
  return Buffer.concat([head, data, crc]);
}

function encodeRgbPng(width, height, rgb) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);

  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function pickCanvas(width, height) {
  const ratio = width / height;

  // 跟官方客户端一致：按「宽高比差值的绝对值」挑最近画布
  return V45_CANVASES.reduce((best, item) => {
    const differ = Math.abs(item.width / item.height - ratio);
    const bestDiffer = Math.abs(best.width / best.height - ratio);
    return differ < bestDiffer ? item : best;
  }, V45_CANVASES[0]);
}

function resizeInto(image, canvas) {
  const scale = Math.min(canvas.width / image.width, canvas.height / image.height);
  const drawWidth = Math.max(1, Math.round(image.width * scale));
  const drawHeight = Math.max(1, Math.round(image.height * scale));
  const offsetX = Math.floor((canvas.width - drawWidth) / 2);
  const offsetY = Math.floor((canvas.height - drawHeight) / 2);
  const out = Buffer.alloc(canvas.width * canvas.height * 3);

  for (let y = 0; y < drawHeight; y += 1) {
    const srcY = Math.min(image.height - 1, Math.floor((y + 0.5) * image.height / drawHeight));

    for (let x = 0; x < drawWidth; x += 1) {
      const srcX = Math.min(image.width - 1, Math.floor((x + 0.5) * image.width / drawWidth));
      const src = (srcY * image.width + srcX) * 4;
      const dst = ((offsetY + y) * canvas.width + (offsetX + x)) * 3;

      out[dst] = image.rgba[src];
      out[dst + 1] = image.rgba[src + 1];
      out[dst + 2] = image.rgba[src + 2];
    }
  }

  return { width: canvas.width, height: canvas.height, rgb: out };
}

// 参考图已经是三种画布之一就原样返回；不是 PNG 或解不开也原样返回，让站点报错
function prepareV45Reference(buffer) {
  const decoded = decodePng(buffer);

  if (!decoded) return null;

  const isAccepted = V45_CANVASES.some((c) =>
    c.width === decoded.width && c.height === decoded.height);

  if (isAccepted) return null;

  const canvas = pickCanvas(decoded.width, decoded.height);
  const resized = resizeInto(decoded, canvas);

  return encodeRgbPng(resized.width, resized.height, resized.rgb);
}

module.exports = { prepareV45Reference, V45_CANVASES };
