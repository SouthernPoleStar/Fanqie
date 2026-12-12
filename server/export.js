'use strict';
/* 导出（TXT / EPUB）、导入（TXT / EPUB）、本地书存储 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

/* ---------------- 极简 ZIP（EPUB 用） ---------------- */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function zipStore(entries) {
  // entries: [{ name, data:Buffer, store?:bool }]
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const raw = e.data;
    const store = Boolean(e.store);
    const data = store ? raw : zlib.deflateRawSync(raw);
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(store ? 0 : 8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, data);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0, 8);
    cen.writeUInt16LE(store ? 0 : 8, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE(0, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(raw.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt16LE(0, 30);
    cen.writeUInt16LE(0, 32);
    cen.writeUInt16LE(0, 34);
    cen.writeUInt16LE(0, 36);
    cen.writeUInt32LE(0, 38);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuf, end]);
}

function unzip(buf) {
  const out = {};
  let p = 0;
  while (p + 30 <= buf.length && buf.readUInt32LE(p) === 0x04034b50) {
    const method = buf.readUInt16LE(p + 8);
    const compSize = buf.readUInt32LE(p + 18);
    const nameLen = buf.readUInt16LE(p + 26);
    const extraLen = buf.readUInt16LE(p + 28);
    const name = buf.slice(p + 30, p + 30 + nameLen).toString('utf8');
    const dataStart = p + 30 + nameLen + extraLen;
    const data = buf.slice(dataStart, dataStart + compSize);
    out[name] = method === 0 ? data : zlib.inflateRawSync(data);
    p = dataStart + compSize;
    // 跳过数据描述符（如有）
    if (buf.readUInt32LE(p) === 0x08074b50) p += 16;
  }
  return out;
}

/* ---------------- EPUB 生成 ---------------- */

function esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildEpub(book, chapters) {
  const uid = 'urn:uuid:' + (book.bookId || Date.now());
  const files = [];
  files.push({ name: 'mimetype', data: Buffer.from('application/epub+zip'), store: true });
  files.push({
    name: 'META-INF/container.xml',
    data: Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>', 'utf8'),
  });
  files.push({
    name: 'OEBPS/style.css',
    data: Buffer.from('body{font-family:serif;line-height:1.8;margin:1em}h1{font-size:1.2em;margin:1em 0 .6em}p{text-indent:2em;margin:.6em 0}', 'utf8'),
  });

  const items = chapters.map((ch, i) => ({ id: 'c' + (i + 1), href: 'text' + (i + 1) + '.xhtml', title: ch.title, text: ch.text }));

  for (const it of items) {
    const paras = String(it.text || '').split(/\n+/).filter((x) => x.trim()).map((p) => '    <p>' + esc(p.trim()) + '</p>').join('\n');
    files.push({
      name: 'OEBPS/' + it.href,
      data: Buffer.from('<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml"><head><title>' + esc(it.title) + '</title><link rel="stylesheet" type="text/css" href="style.css"/></head><body><h1>' + esc(it.title) + '</h1>\n' + paras + '\n</body></html>', 'utf8'),
    });
  }

  const manifest = items.map((it) => '<item id="' + it.id + '" href="' + it.href + '" media-type="application/xhtml+xml"/>').join('\n    ');
  const spine = items.map((it) => '<itemref idref="' + it.id + '"/>').join('\n    ');
  const navPoints = items.map((it, i) => '<navPoint id="n' + (i + 1) + '" playOrder="' + (i + 1) + '"><navLabel><text>' + esc(it.title) + '</text></navLabel><content src="' + it.href + '"/></navPoint>').join('\n    ');

  files.push({
    name: 'OEBPS/content.opf',
    data: Buffer.from('<?xml version="1.0" encoding="utf-8"?>\n<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>' + esc(book.title) + '</dc:title><dc:creator>' + esc(book.author || '') + '</dc:creator><dc:language>zh-CN</dc:language><dc:identifier id="bookid">' + uid + '</dc:identifier></metadata><manifest>\n    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>\n    <item id="css" href="style.css" media-type="text/css"/>\n    ' + manifest + '\n  </manifest><spine toc="ncx">\n    ' + spine + '\n  </spine></package>', 'utf8'),
  });

  files.push({
    name: 'OEBPS/toc.ncx',
    data: Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head><meta name="dtb:uid" content="' + uid + '"/></head><docTitle><text>' + esc(book.title) + '</text></docTitle><navMap>\n    ' + navPoints + '\n  </navMap></ncx>', 'utf8'),
  });

  return zipStore(files);
}

/* ---------------- 导入解析 ---------------- */

const CHAPTER_RE = /^\s*(第\s*[0-9零一二三四五六七八九十百千]+\s*[章节回卷]|Chapter\s+\d+|[0-9]{1,4}[、.．]\s*\S)/;

function splitTxt(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const chapters = [];
  let cur = null;
  for (const line of lines) {
    if (CHAPTER_RE.test(line) && line.trim().length <= 40) {
      if (cur) chapters.push(cur);
      cur = { title: line.trim(), lines: [] };
    } else if (cur) {
      cur.lines.push(line);
    }
  }
  if (cur) chapters.push(cur);
  if (!chapters.length) {
    chapters.push({ title: '正文', lines });
  }
  return chapters.map((c) => ({ title: c.title, text: c.lines.join('\n').trim() }));
}

function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<\/(p|div|h\d|li|br\s*)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseEpub(buf) {
  const files = unzip(buf);
  const opfName = Object.keys(files).find((n) => /\.opf$/i.test(n));
  if (!opfName) throw new Error('不是有效的 EPUB（缺少 content.opf）');
  const opf = files[opfName].toString('utf8');
  const base = opfName.split('/').slice(0, -1).join('/');
  const mTitle = /<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i.exec(opf);
  const mAuthor = /<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i.exec(opf);
  const items = {};
  const reItem = /<item\s+[^>]*id="([^"]+)"[^>]*href="([^"]+)"/gi;
  let mm;
  while ((mm = reItem.exec(opf))) items[mm[1]] = mm[2];
  const spineRe = /<itemref\s+[^>]*idref="([^"]+)"/gi;
  const chapters = [];
  while ((mm = spineRe.exec(opf))) {
    const href = items[mm[1]];
    if (!href) continue;
    const full = (base ? base + '/' : '') + href.replace(/^\.\//, '');
    const f = files[full] || files[decodeURIComponent(full)];
    if (!f) continue;
    const html = f.toString('utf8');
    const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    const h = /<h[12][^>]*>([\s\S]*?)<\/h[12]>/i.exec(html);
    const title = stripHtml((t && t[1]) || (h && h[1]) || '').slice(0, 60) || ('第 ' + (chapters.length + 1) + ' 章');
    chapters.push({ title, text: stripHtml(html) });
  }
  return {
    title: stripHtml((mTitle && mTitle[1]) || '导入的书'),
    author: stripHtml((mAuthor && mAuthor[1]) || ''),
    chapters,
  };
}

/* ---------------- 本地书 ---------------- */

function localDir(dataDir) {
  const d = path.join(dataDir, 'local');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function saveLocal(dataDir, book) {
  const dir = localDir(dataDir);
  const id = book.bookId;
  fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify(book), 'utf8');
  return id;
}

function loadLocal(dataDir, id) {
  const p = path.join(localDir(dataDir), id + '.json');
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function listLocal(dataDir) {
  const dir = localDir(dataDir);
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => {
    try {
      const b = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      return { bookId: b.bookId, title: b.title, author: b.author, chapters: (b.chapters || []).length, local: true };
    } catch (e) { return null; }
  }).filter(Boolean);
}

module.exports = { buildEpub, zipStore, unzip, splitTxt, parseEpub, saveLocal, loadLocal, listLocal, localDir, stripHtml };
