// 全站字体：手机系统里的中文字体只有黑体一套，想换宋体得把字体文件喂给页面。
// 系统自带的 OPPO Serif SC / Noto Serif CJK 没登记进 fonts.xml，
// 光写 font-family 找不到，所以这里直接读文件发出去。
const fs = require('fs');
const path = require('path');

// 合成一个「字体表」：给页面发一个能直接 @font-face 的字体文件。
// 有几套中文字体藏在 ttc（字体集合）里，只取里面的简体中文那一套。

const TTC_SOURCES = {
  // Noto Serif CJK 的第一套简体
  'cjk-serif': { file: '/system/fonts/NotoSerifCJK-Regular.ttc', sub: 2, name: 'Noto Serif CJK SC' },
  // Noto Sans CJK 的第一套简体
  'cjk-sans': { file: '/system/fonts/NotoSansCJK-Regular.ttc', sub: 2, name: 'Noto Sans CJK SC' }
};

// 单文件字体（不用拆）。仓库里自带的字体放在 assets/fonts，
// 系统里的直接用绝对路径。
const SINGLE_SOURCES = {
  // OPPO Serif SC，40MB
  'serif-cjk': '/system/fonts/Oplus-Serif.ttf',
  // 系统默认中文黑体
  'sys-sans': '/system/fonts/SysSans-Hans-Regular.ttf',
  // 以下两个是仓库自带的开源字体（OFL 协议，可免费商用）
  // 霞鹜文楷 GB 轻便版，14MB
  'wenkai-gb': path.join(__dirname, 'assets', 'fonts', 'lxgw-wenkai-gb-lite.ttf'),
  // 文渊圆体，12MB
  'wenyuan-rounded': path.join(__dirname, 'assets', 'fonts', 'wenyuan-rounded-sc.otf'),
  // Long Cang 龙藏体，5MB，开源手写体（OFL 协议，可免费商用）
  'long-cang': path.join(__dirname, 'assets', 'fonts', 'long-cang.ttf')
};

const tmpDir = path.join(__dirname, 'data', 'font-cache');
const built = new Map();

// ttc 里每一个子字体都有一份目录（表偏移）。把第 need 个子字体的表抄出来，
// 重新排一遍偏移，就得到能单独用的 ttf。
function extractTtcSubset(ttcPath, need) {
  const buf = fs.readFileSync(ttcPath);

  if (buf.toString('latin1', 0, 4) !== 'ttcf') return null;

  const count = buf.readUInt32BE(8);
  if (!count || need >= count) return null;

  const dirOffset = buf.readUInt32BE(12 + need * 4);
  const tableCount = buf.readUInt16BE(dirOffset + 4);
  if (!tableCount) return null;

  const tables = [];

  for (let i = 0; i < tableCount; i += 1) {
    const at = dirOffset + 12 + i * 16;
    tables.push({
      tag: buf.slice(at, at + 4),
      checksum: buf.readUInt32BE(at + 4),
      offset: buf.readUInt32BE(at + 8),
      length: buf.readUInt32BE(at + 12)
    });
  }

  const headerSize = 12 + tableCount * 16;
  const pieces = [];
  const records = [];
  let pos = headerSize;

  for (const table of tables) {
    records.push({ tag: table.tag, checksum: table.checksum, offset: pos, length: table.length });
    pieces.push(buf.slice(table.offset, table.offset + table.length));

    const pad = (4 - (table.length % 4)) % 4;
    if (pad) pieces.push(Buffer.alloc(pad));
    pos += table.length + pad;
  }

  const header = Buffer.alloc(headerSize);
  buf.copy(header, 0, dirOffset, dirOffset + 12);
  header.writeUInt16BE(tableCount, 4);

  records.forEach((record, index) => {
    const at = 12 + index * 16;
    record.tag.copy(header, at);
    header.writeUInt32BE(record.checksum, at + 4);
    header.writeUInt32BE(record.offset, at + 8);
    header.writeUInt32BE(record.length, at + 12);
  });

  return Buffer.concat([header, ...pieces]);
}

function prepareSource(key) {
  if (built.has(key)) return built.get(key);

  let result = null;

  try {
    const single = SINGLE_SOURCES[key];

    if (single) {
      if (fs.statSync(single).isFile()) result = single;
    } else if (TTC_SOURCES[key]) {
      const source = TTC_SOURCES[key];

      fs.mkdirSync(tmpDir, { recursive: true });
      const target = path.join(tmpDir, key + '.ttf');

      if (!fs.existsSync(target) || fs.statSync(target).size < 1000) {
        const data = extractTtcSubset(source.file, source.sub);

        if (data) fs.writeFileSync(target, data);
      }

      if (fs.existsSync(target)) result = target;
    }
  } catch (e) {
    result = null;
  }

  built.set(key, result);
  return result;
}

module.exports = function registerFont(app) {
  // 版本 1.2.64 的旧地址，保留给旧页面用
  app.get('/fonts/serif-cjk.woff2', (req, res) => serve(req, res, 'serif-cjk'));
  app.get('/fonts/serif-cjk.ttf', (req, res) => serve(req, res, 'serif-cjk'));

  // 新增：Noto 宋体 / Noto 黑体
  app.get('/fonts/cjk-serif.ttf', (req, res) => serve(req, res, 'cjk-serif'));
  app.get('/fonts/cjk-sans.ttf', (req, res) => serve(req, res, 'cjk-sans'));

  // 仓库自带的两套开源中文字体
  app.get('/fonts/wenkai.ttf', (req, res) => serve(req, res, 'wenkai-gb'));
  app.get('/fonts/wenyuan-rounded.otf', (req, res) => serve(req, res, 'wenyuan-rounded'));
  app.get('/fonts/long-cang.ttf', (req, res) => serve(req, res, 'long-cang'));

  function serve(req, res, key) {
    const file = prepareSource(key);

    if (!file) {
      return res.status(404).json({ error: '这台手机没找到这个字体' });
    }

    let stat;

    try {
      stat = fs.statSync(file);
    } catch (e) {
      return res.status(404).json({ error: '读不到字体文件' });
    }

    const isOtf = /[.]otf$/i.test(file);

    res.setHeader('Content-Type', isOtf ? 'font/otf' : 'font/ttf');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

    fs.createReadStream(file).pipe(res);
  }
};
