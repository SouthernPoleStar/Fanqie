'use strict';
/* 从 src/fanqie.js 移植到 Android WebView：
 * - 网络请求改走原生桥 window.__fqHttp（规避 CORS、由原生处理 gzip 与超时）
 * - fs/path/crypto 改为原生文件桥 + 内置 MD5
 * - 字形反混淆仍使用 opentype.js 与 resources/glyphmap.json
 */
(function (global) {
  const BASE = 'https://fanqienovel.com';
  const IMAGE_BASE = 'https://p3-reading-sign.fqnovelpic.com';
  const WEB_UA =
    'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

  function httpGet(url, opts) {
    return global.__fqHttp(url, Object.assign({ method: 'GET' }, opts || {}));
  }
  function httpPost(url, body, opts) {
    return global.__fqHttp(url, Object.assign({
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body || {}),
    }, opts || {}));
  }
  async function getJson(url, opts) {
    const res = await httpGet(url, opts);
    if (res.status !== 200) throw new Error('HTTP ' + res.status);
    try { return JSON.parse(res.body); } catch (e) { throw new Error('接口返回异常'); }
  }

  /* ---- 轻量 MD5（RFC 1321，UTF-8） ---- */
  function md5(input) {
    const bytes = new TextEncoder().encode(String(input));
    const len = bytes.length;
    const words = [];
    for (let i = 0; i < len; i++) words[i >> 2] = (words[i >> 2] || 0) | (bytes[i] << ((i & 3) * 8));
    words[len >> 2] = (words[len >> 2] || 0) | (0x80 << ((len & 3) * 8));
    const bitLen = len * 8;
    const total = (((len + 8) >> 6) + 1) * 16;
    while (words.length < total) words.push(0);
    words[total - 2] = bitLen >>> 0;
    words[total - 1] = Math.floor(bitLen / 0x100000000) >>> 0;

    const K = new Int32Array(64);
    const S = [
      7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
      5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
      4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
      6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    for (let i = 0; i < 64; i++) K[i] = (Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000)) | 0;

    let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    const rol = (x, n) => (x << n) | (x >>> (32 - n));
    for (let i = 0; i < total; i += 16) {
      let A = a0, B = b0, C = c0, D = d0;
      for (let j = 0; j < 64; j++) {
        let F, g;
        if (j < 16) { F = (B & C) | (~B & D); g = j; }
        else if (j < 32) { F = (D & B) | (~D & C); g = (5 * j + 1) % 16; }
        else if (j < 48) { F = B ^ C ^ D; g = (3 * j + 5) % 16; }
        else { F = C ^ (B | ~D); g = (7 * j) % 16; }
        const tmp = (A + F + K[j] + (words[i + g] | 0)) | 0;
        A = D; D = C; C = B; B = (B + rol(tmp, S[j])) | 0;
      }
      a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
    }
    return [a0, b0, c0, d0].map((v) => {
      let s = '';
      for (let k = 0; k < 4; k++) s += ((v >>> (k * 8)) & 0xff).toString(16).padStart(2, '0');
      return s;
    }).join('');
  }

  function parseCategory(raw) {
    if (!raw) return '';
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return arr.map((x) => x && (x.Name || x.name)).filter(Boolean).slice(0, 3).join(' · ');
    } catch (_) { /* 普通字符串 */ }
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
      for (const id of d.allItemIds || []) chapters.push({ itemId: String(id), title: '', volume: '' });
    }
    return chapters;
  }

  function extractFontUrl(html) {
    const m = html.match(/@font-face\{[^}]*?src:url\((https?:[^)]+?\.(?:woff2|otf|ttf))\)/);
    return m ? m[1] : null;
  }

  function extractJsonObject(str, startIdx) {
    let depth = 0, inStr = false, esc = false;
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
      else if (ch === '}') { depth--; if (depth === 0) return str.slice(startIdx, i + 1); }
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
    try { return JSON.parse(raw); } catch (e) { return null; }
  }

  function htmlToParagraphs(html) {
    if (!html) return [];
    const cleaned = html.replace(/<img[^>]*>/gi, '　[插图]　').replace(/<br\s*\/?>/gi, '\n');
    const out = [];
    for (const part of cleaned.split(/<\/p>/i)) {
      const text = part
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
      if (text) out.push(text);
    }
    return out;
  }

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
    glyphMapCache = JSON.parse(window.FQNative.readAsset('glyphmap.json'));
    return glyphMapCache;
  }

  function fontCacheFile(fontUrl) {
    return window.FQNative.getDataDir() + '/fontmaps/' + md5(fontUrl) + '.json';
  }

  async function getFontMap(fontUrl) {
    const key = fontCacheFile(fontUrl);
    if (window.FQNative.exists(key)) {
      try { return JSON.parse(window.FQNative.readText(key)); } catch (_) { /* 缓存损坏 */ }
    }
    const otfUrl = fontUrl.replace(/\.(woff2|woff)$/i, '.otf');
    const res = await httpGet(otfUrl, { headers: { Accept: '*/*' }, binary: true });
    if (res.status !== 200 || !res.buffer || res.buffer.length < 64) throw new Error('字体下载失败');
    const font = global.opentype.parse(res.buffer.buffer.slice(res.buffer.byteOffset, res.buffer.byteOffset + res.buffer.byteLength));
    const map = (font.tables.cmap && font.tables.cmap.glyphIndexMap) || {};
    const glyphMap = loadGlyphMap();
    const result = {};
    for (const codeStr of Object.keys(map)) {
      const code = Number(codeStr);
      if (code < 0xe000 || code > 0xf8ff) continue;
      const glyph = font.glyphs.get(map[codeStr]);
      if (!glyph) continue;
      const ch = glyphMap[md5(glyphSignature(glyph))];
      if (ch) result[String.fromCharCode(code)] = ch;
    }
    window.FQNative.writeText(key, JSON.stringify(result));
    return result;
  }

  function applyMap(text, map) {
    if (!map) return text;
    let out = '';
    for (const ch of text) out += map[ch] || ch;
    return out;
  }

  async function getChapter(itemId) {
    const res = await httpGet(`${BASE}/reader/${encodeURIComponent(itemId)}`);
    if (res.status !== 200) throw new Error('章节加载失败');
    const html = res.body;
    const data = extractChapterData(html);
    if (!data) throw new Error('章节解析失败');

    let paragraphs = htmlToParagraphs(data.content || '');
    const locked = Boolean(data.isChapterLock || data.isPaidPublication || data.needPay);
    if (hasPua(paragraphs.join('\n'))) {
      const fontUrl = extractFontUrl(html);
      if (fontUrl) {
        try {
          const map = await getFontMap(fontUrl);
          paragraphs = paragraphs.map((p) => applyMap(p, map));
        } catch (e) { /* 保留原文 */ }
      }
    }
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

  global.FQWeb = { BASE, IMAGE_BASE, WEB_UA, httpGet, httpPost, getJson, bookInfo, bookToc, getChapter, getFontMap, md5 };
})(window);
