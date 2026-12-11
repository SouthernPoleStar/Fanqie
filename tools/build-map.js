'use strict';

/**
 * 从基准字体（Source Han Sans SC）生成「字形签名 -> 字符」映射表。
 * 番茄网页正文字体是裁剪后的同名子集，字形轮廓与基准字体一致，
 * 因此可以用轮廓签名反查真实字符。
 *
 * 用法: node tools/build-map.js <基准字体.otf> <输出.json>
 */

const opentype = require('opentype.js');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function glyphSignature(glyph) {
  const cmds = (glyph && glyph.path && glyph.path.commands) || [];
  const parts = [];
  for (const c of cmds) {
    parts.push(c.type);
    if (c.type === 'Z') continue;
    parts.push(Math.round(c.x || 0), Math.round(c.y || 0));
    if (c.type === 'C') parts.push(Math.round(c.x1 || 0), Math.round(c.y1 || 0), Math.round(c.x2 || 0), Math.round(c.y2 || 0));
    if (c.type === 'Q') parts.push(Math.round(c.x1 || 0), Math.round(c.y1 || 0));
  }
  return parts.join(',');
}

/**
 * 同一字形可能对应多个码位（如部首 ⾯ 与汉字 面），
 * 这里给码位排优先级，优先保留常用汉字。
 */
function codeRank(code) {
  if (code >= 0x4e00 && code <= 0x9fff) return 0;
  if (code >= 0x3400 && code <= 0x4dbf) return 1;
  if (code >= 0x20000 && code <= 0x2a6df) return 2;
  if (code >= 0x3040 && code <= 0x30ff) return 3;
  if (code >= 0x3000 && code <= 0x303f) return 4;
  if (code >= 0xff00 && code <= 0xffef) return 5;
  if (code >= 0xf900 && code <= 0xfaff) return 7;
  if (code >= 0x2e80 && code <= 0x2fdf) return 9;
  return 6;
}

function main() {
  const src = process.argv[2];
  const dst = process.argv[3] || path.join(__dirname, '..', 'resources', 'glyphmap.json');
  if (!src) {
    console.error('用法: node tools/build-map.js <字体.otf> [输出.json]');
    process.exit(1);
  }
  console.log('读取字体', src);
  const buf = fs.readFileSync(src);
  const font = opentype.parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  const cmap = (font.tables.cmap && font.tables.cmap.glyphIndexMap) || {};
  const out = {};
  const rankOf = {};
  let count = 0;
  for (const key of Object.keys(cmap)) {
    const code = Number(key);
    if (!Number.isFinite(code) || code < 0x20) continue;
    const glyph = font.glyphs.get(cmap[key]);
    if (!glyph) continue;
    const sig = glyphSignature(glyph);
    if (!sig) continue;
    const hash = crypto.createHash('md5').update(sig).digest('hex');
    const rank = codeRank(code);
    if (!out[hash] || rank < rankOf[hash]) {
      if (!out[hash]) count++;
      out[hash] = String.fromCodePoint(code);
      rankOf[hash] = rank;
    }
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, JSON.stringify(out), 'utf8');
  console.log(`写入 ${dst}: ${count} 个字形, ${(fs.statSync(dst).size / 1024).toFixed(0)} KB`);
}

main();
