'use strict';

const https = require('https');
const zlib = require('zlib');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const opentype = require('opentype.js');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const BASE = 'https://fanqienovel.com';
const IMAGE_BASE = 'https://p3-reading-sign.fqnovelpic.com';

function httpGet(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method: 'GET',
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/json,*/*',
          'Accept-Language': 'zh-CN,zh;q=0.9',
          Referer: BASE + '/',
          'Accept-Encoding': 'gzip, deflate, br',
          ...(opts.headers || {}),
        },
        timeout: opts.timeout || 20000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let buf = Buffer.concat(chunks);
          const enc = res.headers['content-encoding'];
          try {
            if (enc === 'gzip') buf = zlib.gunzipSync(buf);
            else if (enc === 'deflate') buf = zlib.inflateSync(buf);
            else if (enc === 'br') buf = zlib.brotliDecompressSync(buf);
          } catch (_) {
            /* ignore decode errors */
          }
          resolve({ status: res.statusCode, headers: res.headers, body: buf.toString('utf8'), buffer: buf });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.end();
  });
}

async function getJson(url) {
  const res = await httpGet(url);
  if (res.status !== 200) throw new Error('HTTP ' + res.status);
  try {
    return JSON.parse(res.body);
  } catch (e) {
    throw new Error('接口返回异常');
  }
}

function httpPost(url, body, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = typeof body === 'string' ? body : JSON.stringify(body || {});
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method: 'POST',
        headers: {
          'User-Agent': UA,
          Accept: 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9',
          Referer: BASE + '/',
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'Accept-Encoding': 'gzip, deflate, br',
          ...(opts.headers || {}),
        },
        timeout: opts.timeout || 20000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let buf = Buffer.concat(chunks);
          const enc = res.headers['content-encoding'];
          try {
            if (enc === 'gzip') buf = zlib.gunzipSync(buf);
            else if (enc === 'deflate') buf = zlib.inflateSync(buf);
            else if (enc === 'br') buf = zlib.brotliDecompressSync(buf);
          } catch (_) {
            /* ignore */
          }
          resolve({ status: res.statusCode, headers: res.headers, body: buf.toString('utf8') });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.write(payload);
    req.end();
  });
}

/* ---------------- 书籍信息 ---------------- */

function parseCategory(raw) {
  if (!raw) return '';
  try {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) {
      return arr.map((x) => x && (x.Name || x.name)).filter(Boolean).slice(0, 3).join(' · ');
    }
  } catch (_) {
    /* 普通字符串 */
  }
  return String(raw).slice(0, 24);
}

async function bookInfo(bookId) {
  const json = await getJson(`${BASE}/api/book/info?bookId=${encodeURIComponent(bookId)}`);
  const d = json.data || {};
  return {
    bookId: String(d.bookId || bookId),
    title: d.bookName || d.originalBookName || '未知书名',
    author: d.authorName || d.author || '佚名',
    cover: d.thumbUri || d.audioThumbUri || '',
    abstract: d.abstract || d.description || '',
    category: parseCategory(d.category || d.categoryV2),
    words: d.wordNumber || 0,
    readCount: d.readCount || 0,
    status: String(d.creationStatus) === '0' ? '已完结' : (String(d.creationStatus) === '1' ? '连载中' : ''),
    lastChapter: d.lastChapterTitle || '',
  };
}

/* ---------------- 目录 ---------------- */

async function bookToc(bookId) {
  const json = await getJson(`${BASE}/api/reader/directory/detail?bookId=${encodeURIComponent(bookId)}`);
  const d = json.data || {};
  const chapters = [];
  const volumes = d.chapterListWithVolume || [];
  for (const vol of volumes) {
    if (!vol || typeof vol !== 'object') continue;
    for (const key of Object.keys(vol)) {
      const c = vol[key];
      if (!c || !c.itemId) continue;
      chapters.push({
        itemId: String(c.itemId),
        title: c.title || c.chapterName || '',
        volume: c.volume_name || '',
        order: Number(c.realChapterOrder || 0),
      });
    }
  }
  chapters.sort((a, b) => (a.order || 0) - (b.order || 0));
  if (!chapters.length) {
    const ids = d.allItemIds || [];
    for (const id of ids) chapters.push({ itemId: String(id), title: '', volume: '' });
  }
  return chapters;
}

/* ---------------- 章节正文 ---------------- */

function extractFontUrl(html) {
  const m = html.match(/@font-face\{[^}]*?src:url\((https?:[^)]+?\.(?:woff2|otf|ttf))\)/);
  return m ? m[1] : null;
}

function extractJsonObject(str, startIdx) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = startIdx; i < str.length; i++) {
    const ch = str[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return str.slice(startIdx, i + 1);
    }
  }
  return null;
}

function extractChapterData(html) {
  const marker = '"chapterData":';
  const idx = html.indexOf(marker);
  if (idx < 0) return null;
  const brace = html.indexOf('{', idx + marker.length);
  if (brace < 0) return null;
  const raw = extractJsonObject(html, brace);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

function htmlToParagraphs(html) {
  if (!html) return [];
  const cleaned = html
    .replace(/<img[^>]*>/gi, '　[插图]　')
    .replace(/<br\s*\/?>/gi, '\n');
  const parts = cleaned.split(/<\/p>/i);
  const out = [];
  for (const part of parts) {
    const text = part
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .trim();
    if (text) out.push(text);
  }
  return out;
}

/* ---------------- 字体反混淆 ---------------- */

const hasPua = (s) => /[\uE000-\uF8FF]/.test(s);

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

let glyphMapCache = null;
function loadGlyphMap() {
  if (glyphMapCache) return glyphMapCache;
  const file = path.join(__dirname, '..', 'resources', 'glyphmap.json');
  glyphMapCache = JSON.parse(fs.readFileSync(file, 'utf8'));
  return glyphMapCache;
}

function fontCacheDir(userData) {
  const dir = path.join(userData, 'fontmaps');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function getFontMap(fontUrl, userData) {
  const key = crypto.createHash('md5').update(fontUrl).digest('hex');
  const dir = fontCacheDir(userData);
  const cacheFile = path.join(dir, key + '.json');
  if (fs.existsSync(cacheFile)) {
    try {
      return JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    } catch (_) {
      /* ignore corrupt cache */
    }
  }
  const otfUrl = fontUrl.replace(/\.(woff2|woff)$/i, '.otf');
  const res = await httpGet(otfUrl, { headers: { Accept: '*/*' } });
  if (res.status !== 200) throw new Error('字体下载失败');
  const buf = res.buffer || Buffer.from(res.body, 'binary');
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const font = opentype.parse(ab);
  const map = font.tables.cmap.glyphIndexMap || {};
  const glyphMap = loadGlyphMap();
  const result = {};
  for (const codeStr of Object.keys(map)) {
    const code = Number(codeStr);
    if (code < 0xe000 || code > 0xf8ff) continue;
    const gid = map[codeStr];
    const glyph = font.glyphs.get(gid);
    if (!glyph) continue;
    const hash = crypto.createHash('md5').update(glyphSignature(glyph)).digest('hex');
    const ch = glyphMap[hash];
    if (ch) result[String.fromCharCode(code)] = ch;
  }
  fs.writeFileSync(cacheFile, JSON.stringify(result), 'utf8');
  return result;
}

function applyMap(text, map) {
  if (!map) return text;
  let out = '';
  for (const ch of text) out += map[ch] || ch;
  return out;
}

async function getChapter(itemId, userData) {
  const res = await httpGet(`${BASE}/reader/${encodeURIComponent(itemId)}`);
  if (res.status !== 200) throw new Error('章节加载失败');
  const html = res.body;
  const data = extractChapterData(html);
  if (!data) throw new Error('章节解析失败');

  let paragraphs = htmlToParagraphs(data.content || '');
  const locked = Boolean(data.isChapterLock || data.isPaidPublication || data.needPay);
  const rawText = paragraphs.join('\n');
  if (hasPua(rawText)) {
    const fontUrl = extractFontUrl(html);
    if (fontUrl) {
      try {
        const map = await getFontMap(fontUrl, userData);
        paragraphs = paragraphs.map((p) => applyMap(p, map));
      } catch (e) {
        /* 保留原文，界面会提示异常 */
      }
    }
  }
  // 图片占位域名
  paragraphs = paragraphs.map((p) => p.replace(/\{\{image_domain\}\}/g, IMAGE_BASE));

  return {
    itemId: String(data.itemId || itemId),
    title: data.title || '',
    paragraphs,
    locked,
    wordCount: Number(data.chapterWordNumber || 0),
    prevItemId: data.preItemId ? String(data.preItemId) : '',
    nextItemId: data.nextItemId ? String(data.nextItemId) : '',
    bookName: data.bookName || '',
    order: data.realChapterOrder || '',
    decoded: paragraphs.join('').length > 0,
  };
}

module.exports = { bookInfo, bookToc, getChapter, httpGet, httpPost, getJson, BASE, UA, IMAGE_BASE };
