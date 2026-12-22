// 全站字体：手机系统里的中文字体只有黑体一套，想换宋体得把字体文件喂给页面。
// 系统自带的 OPPO Serif SC / Noto Serif CJK 没登记进 fonts.xml，
// 光写 font-family 找不到，所以这里直接读文件发出去。
const fs = require('fs');
const path = require('path');

// 按优先级找，哪个在就用哪个
const CANDIDATES = [
  '/system/fonts/Oplus-Serif.ttf',
  '/system/fonts/NotoSerifCJK-Regular.ttc',
  '/system/fonts/SysSans-Hans-Regular.ttf'
];

let cached = null;

function findFont() {
  if (cached !== null) return cached;

  for (const file of CANDIDATES) {
    try {
      if (fs.statSync(file).isFile() && fs.statSync(file).size > 0) {
        cached = file;
        return cached;
      }
    } catch (e) {
      // 没有就试下一个
    }
  }

  cached = '';
  return cached;
}

module.exports = function registerFont(app) {
  // /fonts/serif-cjk.ttf：中文字体，页面里 @font-face 用
  app.get('/fonts/serif-cjk.woff2', (req, res) => serve(req, res));
  app.get('/fonts/serif-cjk.ttf', (req, res) => serve(req, res));

  function serve(req, res) {
    const file = findFont();

    if (!file) {
      return res.status(404).json({ error: '这台手机没找到中文衬线字体' });
    }

    let stat;

    try {
      stat = fs.statSync(file);
    } catch (e) {
      return res.status(404).json({ error: '读不到字体文件' });
    }

    res.setHeader('Content-Type', 'font/ttf');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

    fs.createReadStream(file).pipe(res);
  }
};
