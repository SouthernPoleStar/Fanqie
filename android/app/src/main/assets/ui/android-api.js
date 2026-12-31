'use strict';
/* Android 端 API 适配层：在 WebView 内实现原 server/server.js 的路由协议，
 * 网络与文件能力由 Kotlin 原生桥提供，不再需要 Node 服务与本地 HTTP 端口。
 */
(function (global) {
  const W = global.FQWeb;
  const N = global.FQNative;
  const DATA_DIR = N.getDataDir();
  const UA = W.WEB_UA;
  const BASE = W.BASE;
  const SHELF_QUERY = 'aid=1967&iid=0&version_code=57700&update_version_code=57700';

  /* ---------------- 原生 HTTP 桥 ---------------- */
  let httpSeq = 0;
  const httpPending = new Map();
  global.__fqHttp = function (url, opts) {
    const o = opts || {};
    const id = ++httpSeq;
    return new Promise((resolve, reject) => {
      httpPending.set(id, { resolve, reject });
      try {
        N.http(
          id,
          String(url),
          String(o.method || 'GET'),
          JSON.stringify(o.headers || {}),
          o.body == null ? '' : String(o.body),
          Number(o.timeout || 20000),
          Boolean(o.binary)
        );
      } catch (e) {
        httpPending.delete(id);
        reject(e);
      }
    });
  };
  global.__fqHttpCallback = function (id, status, headersJson, bodyB64, error) {
    const item = httpPending.get(id);
    if (!item) return;
    httpPending.delete(id);
    if (error) return item.reject(new Error(error));
    let headers = {};
    try { headers = JSON.parse(headersJson || '{}'); } catch (_) { /* ignore */ }
    const bin = b64ToBytes(bodyB64 || '');
    let body = '';
    try { body = new TextDecoder('utf-8').decode(bin); } catch (_) { /* ignore */ }
    item.resolve({ status: Number(status) || 0, headers, body, buffer: bin });
  };

  /* ---------------- Python 签名引擎桥 ---------------- */
  let engineSeq = 0;
  const enginePending = new Map();
  function engineCall(method, args, timeoutMs) {
    const id = ++engineSeq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(function () {
        enginePending.delete(id);
        reject(new Error('App 签名引擎请求超时'));
      }, timeoutMs || 90000);
      enginePending.set(id, { resolve, reject, timer });
      try {
        N[method](id, ...args);
      } catch (e) {
        clearTimeout(timer);
        enginePending.delete(id);
        reject(e);
      }
    });
  }
  global.__fqEngineCallback = function (id, jsonStr) {
    const item = enginePending.get(id);
    if (!item) return;
    enginePending.delete(id);
    clearTimeout(item.timer);
    let data = {};
    try { data = JSON.parse(jsonStr || '{}'); } catch (_) { /* ignore */ }
    if (!data.ok) return item.reject(new Error(data.error || 'App 签名引擎请求失败'));
    item.resolve(data);
  };

  /* ---------------- 工具 ---------------- */
  const enc = (s) => new TextEncoder().encode(String(s == null ? '' : s));
  const dec = (u8) => new TextDecoder('utf-8').decode(u8);
  function b64ToBytes(b64) {
    const bin = atob(b64 || '');
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function bytesToB64(u8) {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < u8.length; i += chunk) {
      bin += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
    }
    return btoa(bin);
  }
  function readJson(name, fallback) {
    try { return JSON.parse(N.readText(DATA_DIR + '/' + name)); } catch (e) { return fallback; }
  }
  function writeJson(name, obj) {
    N.writeText(DATA_DIR + '/' + name, JSON.stringify(obj));
  }
  function fail(error, hint, status) {
    const e = new Error(error);
    e.hint = hint;
    e.status = status || 500;
    throw e;
  }
  function fixCover(url) {
    if (!url) return '';
    try {
      const u = new URL(url);
      if (/bytecdn\.cn$/.test(u.hostname) || /byteimg\.com$/.test(u.hostname)) u.hostname = 'p3-novel.byteimg.com';
      return u.toString();
    } catch (e) { return url; }
  }

  /* ---------------- 会话 ---------------- */
  function loadSession() {
    try {
      const raw = N.getSessionMeta();
      const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (obj && typeof obj === 'object') return obj;
    } catch (_) { /* ignore */ }
    return { cookie: '', name: '', avatar: '', userId: '' };
  }
  async function loginWithCookie(cookie) {
    if (!cookie || cookie.length < 8) fail('登录信息为空', '', 400);
    const res = await W.httpGet('https://fanqienovel.com/api/user/info', {
      headers: { Accept: 'application/json', Cookie: cookie, Referer: BASE + '/' },
    });
    let json;
    try { json = JSON.parse(res.body); } catch (e) { fail('登录校验失败', '', 502); }
    if (json.code !== 0 && json.code !== '0') {
      const err = new Error(json.message || '登录状态无效');
      err.invalid = true;
      throw err;
    }
    const d = json.data || {};
    const u = d.user_info || d.userInfo || d;
    const info = {
      name: u.user_name || u.name || u.screen_name || u.nickname || '已登录',
      avatar: u.user_avatar || u.avatar_url || u.avatar_uri || '',
      userId: String(u.user_id || u.uid || ''),
    };
    N.saveSessionCookie(cookie, info.name, info.avatar, info.userId);
    return info;
  }

  /* ---------------- 搜索 / 榜单 ---------------- */
  async function sdkSearch(keyword, offset) {
    const url = 'https://api-sinfonlinea.fanqiesdk.com/api/novel/channel/homepage/search/search/v1/?aid=1967&q=' +
      encodeURIComponent(keyword) + '&offset=' + (offset || 0);
    const res = await W.httpGet(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json', Referer: BASE + '/' },
    });
    if (res.status !== 200 || !res.body) fail('搜索接口无响应', '', 502);
    const json = JSON.parse(res.body);
    if (json.code !== 0) fail(json.message || '搜索失败', '', 502);
    const data = json.data || {};
    const list = (data.ret_data || []).map((it) => ({
      bookId: String(it.book_id || ''),
      title: it.title || '未知书名',
      author: it.author || '佚名',
      cover: fixCover(it.thumb_url || it.audio_thumb_uri || ''),
      abstract: it.abstract || '',
      category: it.category || '',
      score: it.score || '',
      status: String(it.creation_status) === '0' ? '已完结' : (String(it.creation_status) === '1' ? '连载中' : ''),
    }));
    return { list, hasMore: Boolean(data.has_more), nextOffset: data.offset || (offset || 0) + list.length };
  }
  async function bingSearch(keyword) {
    const res = await W.httpGet('https://cn.bing.com/search?q=' + encodeURIComponent(keyword + ' site:fanqienovel.com'), {
      headers: { Accept: 'text/html,application/xhtml+xml', Referer: 'https://cn.bing.com/' },
    });
    const ids = [];
    const re = /https?:\/\/fanqienovel\.com\/page\/(\d{10,25})/g;
    let m;
    while ((m = re.exec(res.body || ''))) if (!ids.includes(m[1])) ids.push(m[1]);
    return ids.slice(0, 12);
  }
  async function searchBooks(keyword, offset) {
    try { return await sdkSearch(keyword, offset); } catch (e) {
      if ((offset || 0) > 0) return { list: [], hasMore: false, nextOffset: offset };
      const ids = await bingSearch(keyword);
      const list = [];
      for (const id of ids) {
        try { const info = await W.bookInfo(id); if (info && info.title) list.push(info); } catch (_) { /* ignore */ }
      }
      return { list, hasMore: false, nextOffset: list.length };
    }
  }
  let rankCache = { at: 0, books: [] };
  async function rankBooks(limit) {
    limit = limit || 12;
    if (Date.now() - rankCache.at < 10 * 60 * 1000 && rankCache.books.length) return rankCache.books;
    try {
      const res = await W.httpGet('https://fanqienovel.com/api/author/misc/top_book_list/v1/', {
        headers: { Accept: 'application/json', Referer: BASE + '/' },
      });
      const j = JSON.parse(res.body);
      const books = (j.book_list || []).slice(0, limit).map((b) => ({
        bookId: String(b.book_id || ''), title: b.book_name || '', author: b.author || '',
        cover: fixCover(b.thumb_url || ''), category: b.category || '',
        words: Number(b.word_number) || 0, score: b.rank_score || '', abstract: b.abstract || '',
      })).filter((b) => b.bookId && b.title);
      if (books.length) { rankCache = { at: Date.now(), books }; return books; }
    } catch (_) { /* 网页兜底 */ }
    const res = await W.httpGet('https://fanqienovel.com/rank');
    const ids = [];
    const re = /\/page\/(\d{10,25})/g;
    let m;
    while ((m = re.exec(res.body || ''))) if (!ids.includes(m[1])) ids.push(m[1]);
    const books = [];
    for (const id of ids.slice(0, limit)) {
      try { const info = await W.bookInfo(id); if (info && info.title) books.push(info); } catch (_) { /* ignore */ }
    }
    rankCache = { at: Date.now(), books };
    return books;
  }

  /* ---------------- 评论 / 官方书架 ---------------- */
  function mapComment(c) {
    const u = c.user_info || {};
    return {
      id: String(c.comment_id || ''), user: u.user_name || '书友',
      avatar: u.user_avatar || '', isAuthor: !!u.is_author, text: c.text || '',
      likes: Number(c.digg_count || 0), replies: Number(c.reply_count || 0),
      score: Number(c.score || 0), time: Number(c.create_timestamp || 0),
      itemId: String(c.item_id || ''),
      replyList: (c.reply_list || []).slice(0, 3).map((r) => ({
        user: (r.user_info || {}).user_name || '书友', text: r.text || '',
      })),
    };
  }
  async function fetchComments(bookId, itemId, offset, count) {
    const base = itemId
      ? `https://fanqienovel.com/reading/ugc/novel_comment/item/v1/?book_id=${encodeURIComponent(bookId)}&item_id=${encodeURIComponent(itemId)}`
      : `https://fanqienovel.com/reading/ugc/novel_comment/book/v1/?book_id=${encodeURIComponent(bookId)}`;
    const url = `${base}&count=${count}&offset=${offset}&aid=1967`;
    const session = loadSession();
    const headers = { Accept: 'application/json', Referer: `https://fanqienovel.com/page/${bookId}` };
    if (session.cookie) headers.Cookie = session.cookie;
    const res = await W.httpGet(url, { headers });
    const json = JSON.parse(res.body);
    if (json.code !== 0 && json.code !== '0') fail(json.message || '评论加载失败', '', 502);
    const d = json.data || {};
    const list = (d.comment || d.comments || []).map(mapComment);
    return {
      list, hasMore: Boolean(d.has_more),
      nextOffset: Number(d.next_offset || offset + list.length),
      total: Number(d.comment_cnt || 0),
    };
  }
  async function postComment(bookId, itemId, text) {
    const session = loadSession();
    if (!session.cookie) fail('请先登录', '', 401);
    const body = { book_id: String(bookId), item_id: String(itemId || ''), text: String(text), comment_type: 0 };
    const res = await W.httpPost('https://fanqienovel.com/reading/ugc/novel_comment/book/v1/?aid=1967', body, {
      headers: {
        Cookie: session.cookie,
        Referer: itemId ? `https://fanqienovel.com/reader/${itemId}` : `https://fanqienovel.com/page/${bookId}`,
        Origin: 'https://fanqienovel.com',
      },
    });
    let json = null;
    try { json = JSON.parse(res.body); } catch (_) { /* ignore */ }
    if (!json) fail('发送失败（接口无响应）', '', 502);
    if (json.code !== 0 && json.code !== '0') fail(json.message || '发送失败', '', 502);
    return true;
  }
  function shelfHeaders(session, withOrigin) {
    const h = { Accept: 'application/json', Cookie: session.cookie, Referer: BASE + '/' };
    if (withOrigin) h.Origin = 'https://fanqienovel.com';
    return h;
  }
  function parseShelfResponse(body) {
    let json;
    try { json = JSON.parse(body || '{}'); } catch (e) { fail('官方书架返回异常', '', 502); }
    const code = Number(json.code);
    if (code === 101119 || code === 101108 || code === -1 || (json.message && /登录/.test(json.message))) {
      fail('请先登录番茄账号（登录状态可能已过期）', '', 401);
    }
    if (code !== 0) fail(json.message || ('官方书架接口失败（' + code + '）'), '', 502);
    return json;
  }
  function normalizeShelfEntry(row, groups) {
    const r = row || {};
    const id = String(r.book_id || r.bookId || '').trim();
    if (!id || (Number(r.book_type || r.bookType || 0) || 0) !== 0) return null;
    const groupId = String(r.group_id || r.groupId || '');
    return {
      bookId: id, title: r.book_name || r.bookName || r.title || '',
      author: r.author || r.author_name || r.authorName || '',
      cover: r.thumb_url || r.thumbUrl || r.thumb_uri || r.thumbUri || '',
      category: r.category_name || r.category || r.categoryName || '',
      words: Number(r.word_number || r.wordNumber || 0) || 0, score: r.score || '',
      lastItemId: String(r.last_chapter_item_id || r.lastChapterItemId || r.item_id || r.itemId || ''),
      groupId, groupName: r.group_name || r.groupName || (groups && groups[groupId]) || '',
      addShelfTime: Number(r.add_shelf_time || r.addShelfTime || 0) || 0, official: true,
    };
  }
  function shelfMetaFromDetail(row) {
    const r = row || {};
    const id = String(r.book_id || r.bookId || '');
    if (!id) return null;
    return {
      bookId: id, title: r.book_name || r.bookName || r.title || '',
      author: r.author || r.author_name || r.authorName || '',
      cover: r.thumb_url || r.thumbUrl || r.thumb_uri || r.thumbUri || '',
      category: r.category || r.category_name || r.categoryName || '',
      words: Number(r.word_number || r.wordNumber || 0) || 0, score: r.score || '',
    };
  }
  async function hydrateShelfBooks(session, entries) {
    const headers = shelfHeaders(session, true);
    const meta = {};
    const ids = entries.map((e) => e.bookId);
    for (let i = 0; i < entries.length; i += 50) {
      const chunk = entries.slice(i, i + 50);
      try {
        const res = await W.httpPost('https://fanqienovel.com/api/bookshelf/multidetail',
          { books: chunk.map((e) => ({ book_id: e.bookId, item_id: e.lastItemId || '' })) }, { headers });
        const json = parseShelfResponse(res.body);
        for (const row of (json.data && (json.data.detail_list || json.data.detailList)) || []) {
          const m = shelfMetaFromDetail(row);
          if (m && m.title) meta[m.bookId] = m;
        }
      } catch (e) { if (/登录/.test(e.message)) throw e; }
    }
    const missing = ids.filter((id) => !meta[id] || !meta[id].title);
    if (missing.length) {
      try {
        const res = await W.httpPost('https://fanqienovel.com/api/book/simple/info', { book_ids: missing }, { headers });
        const json = parseShelfResponse(res.body);
        for (const row of (json.data && (json.data.bookList || json.data.book_list)) || []) {
          const m = shelfMetaFromDetail(row);
          if (m && m.title) meta[m.bookId] = m;
        }
      } catch (e) { if (/登录/.test(e.message)) throw e; }
    }
    return entries.map((e) => {
      const m = meta[e.bookId] || {};
      return Object.assign({}, e, {
        title: m.title || e.title || ('书籍 ' + e.bookId.slice(-6)),
        author: m.author || e.author || '', cover: fixCover(m.cover || e.cover || ''),
        category: m.category || e.category || '', words: m.words || e.words || 0,
        score: m.score || e.score || '',
      });
    });
  }
  async function officialShelfInfo() {
    const session = loadSession();
    if (!session.cookie) fail('请先登录番茄账号', '', 401);
    const res = await W.httpGet('https://fanqienovel.com/reading/bookapi/bookshelf/info/v:version/?' + SHELF_QUERY, {
      headers: shelfHeaders(session, false),
    });
    const json = parseShelfResponse(res.body);
    const data = json.data || {};
    const groups = {};
    for (const g of (Array.isArray(data.group_data) ? data.group_data : (Array.isArray(data.groupData) ? data.groupData : []))) {
      groups[String(g.id || g.group_id || '')] = g.name || g.group_name || '';
    }
    const rows = Array.isArray(data.book_shelf_info) ? data.book_shelf_info : (Array.isArray(data.bookShelfInfo) ? data.bookShelfInfo : []);
    const seen = new Set();
    const entries = [];
    for (const row of rows) {
      const e = normalizeShelfEntry(row, groups);
      if (e && !seen.has(e.bookId)) { seen.add(e.bookId); entries.push(e); }
    }
    return hydrateShelfBooks(session, entries);
  }
  async function officialShelfMutation(kind, book) {
    const session = loadSession();
    if (!session.cookie) fail('请先登录番茄账号', '', 401);
    const id = String(book.bookId || book.book_id || '').trim();
    if (!id) fail('缺少书籍 ID', '', 400);
    const item = { asterisked: false, modify_time: Date.now(), book_type: 0, book_id: id };
    if (kind !== 'add') item.remove_type = 1;
    const payload = kind === 'add' ? { identify_data: [item], add_book_source: 0 } : { identify_data: [item] };
    const res = await W.httpPost(
      'https://fanqienovel.com/reading/bookapi/bookshelf/' + (kind === 'add' ? 'add' : 'delete') + '/v:version/?' + SHELF_QUERY,
      payload, { headers: shelfHeaders(session, true) }
    );
    return parseShelfResponse(res.body);
  }

  /* ---------------- 本地书 / TXT-EPUB 导入导出 ---------------- */
  const CHAPTER_RE = /^\s*(第\s*[0-9零一二三四五六七八九十百千]+\s*[章节回卷]|Chapter\s+\d+|[0-9]{1,4}[、.．]\s*\S)/;
  function splitTxt(text) {
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    const chapters = [];
    let cur = null;
    for (const line of lines) {
      if (CHAPTER_RE.test(line) && line.trim().length <= 40) {
        if (cur) chapters.push(cur);
        cur = { title: line.trim(), lines: [] };
      } else if (cur) cur.lines.push(line);
    }
    if (cur) chapters.push(cur);
    if (!chapters.length) chapters.push({ title: '正文', lines });
    return chapters.map((c) => ({ title: c.title, text: c.lines.join('\n').trim() }));
  }
  function stripHtml(html) {
    return String(html || '')
      .replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<\/(p|div|h\d|li|br\s*)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
      .replace(/\n{3,}/g, '\n\n').trim();
  }
  function parseEpub(files) {
    const opfName = Object.keys(files).find((n) => /\.opf$/i.test(n));
    if (!opfName) fail('不是有效的 EPUB（缺少 content.opf）', '', 400);
    const opf = dec(b64ToBytes(files[opfName]));
    const base = opfName.split('/').slice(0, -1).join('/');
    const mTitle = /<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i.exec(opf);
    const mAuthor = /<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i.exec(opf);
    const items = {};
    const reItem = /<item\s+[^>]*id="([^"]+)"[^>]*href="([^"]+)"/gi;
    let mm;
    while ((mm = reItem.exec(opf))) items[mm[1]] = mm[2];
    const chapters = [];
    const spineRe = /<itemref\s+[^>]*idref="([^"]+)"/gi;
    while ((mm = spineRe.exec(opf))) {
      const href = items[mm[1]];
      if (!href) continue;
      const full = (base ? base + '/' : '') + href.replace(/^\.\//, '');
      const f = files[full] || files[decodeURIComponent(full)];
      if (!f) continue;
      const html = dec(b64ToBytes(f));
      const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
      const h = /<h[12][^>]*>([\s\S]*?)<\/h[12]>/i.exec(html);
      const title = stripHtml((t && t[1]) || (h && h[1]) || '').slice(0, 60) || ('第 ' + (chapters.length + 1) + ' 章');
      chapters.push({ title, text: stripHtml(html) });
    }
    return { title: stripHtml((mTitle && mTitle[1]) || '导入的书'), author: stripHtml((mAuthor && mAuthor[1]) || ''), chapters };
  }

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
    // 仅使用 store（无压缩），避免浏览器端引入 deflate 实现；EPUB 规范允许
    const parts = [], central = [];
    let offset = 0;
    const u16 = (n) => [n & 0xff, (n >>> 8) & 0xff];
    const u32 = (n) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
    for (const e of entries) {
      const nameBuf = enc(e.name);
      const raw = typeof e.data === 'string' ? enc(e.data) : e.data;
      const crc = crc32(raw);
      const local = new Uint8Array([...u32(0x04034b50), ...u16(20), ...u16(0), ...u16(0),
        ...u16(0), ...u16(0), ...u32(crc), ...u32(raw.length), ...u32(raw.length),
        ...u16(nameBuf.length), ...u16(0)]);
      parts.push(local, nameBuf, raw);
      const cen = new Uint8Array([...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0), ...u16(0),
        ...u16(0), ...u16(0), ...u32(crc), ...u32(raw.length), ...u32(raw.length),
        ...u16(nameBuf.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset)]);
      central.push(cen, nameBuf);
      offset += local.length + nameBuf.length + raw.length;
    }
    const centralBuf = new Uint8Array(central.reduce((s, a) => s + a.length, 0));
    let p = 0;
    for (const a of central) { centralBuf.set(a, p); p += a.length; }
    const end = new Uint8Array([...u32(0x06054b50), ...u16(0), ...u16(0),
      ...u16(entries.length), ...u16(entries.length), ...u32(centralBuf.length), ...u32(offset), ...u16(0)]);
    const out = new Uint8Array(offset + centralBuf.length + end.length);
    let q = 0;
    for (const a of parts) { out.set(a, q); q += a.length; }
    out.set(centralBuf, q); q += centralBuf.length;
    out.set(end, q);
    return out;
  }
  function xmlEsc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function buildEpub(book, chapters) {
    const uid = 'urn:uuid:' + (book.bookId || Date.now());
    const files = [
      { name: 'mimetype', data: enc('application/epub+zip') },
      { name: 'META-INF/container.xml', data: enc('<?xml version="1.0" encoding="UTF-8"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>') },
      { name: 'OEBPS/style.css', data: enc('body{font-family:serif;line-height:1.8;margin:1em}h1{font-size:1.2em;margin:1em 0 .6em}p{text-indent:2em;margin:.6em 0}') },
    ];
    const items = chapters.map((ch, i) => ({ id: 'c' + (i + 1), href: 'text' + (i + 1) + '.xhtml', title: ch.title, text: ch.text }));
    for (const it of items) {
      const paras = String(it.text || '').split(/\n+/).filter((x) => x.trim())
        .map((p) => '    <p>' + xmlEsc(p.trim()) + '</p>').join('\n');
      files.push({
        name: 'OEBPS/' + it.href,
        data: enc('<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml"><head><title>' +
          xmlEsc(it.title) + '</title><link rel="stylesheet" type="text/css" href="style.css"/></head><body><h1>' +
          xmlEsc(it.title) + '</h1>\n' + paras + '\n</body></html>'),
      });
    }
    const manifest = items.map((it) => '<item id="' + it.id + '" href="' + it.href + '" media-type="application/xhtml+xml"/>').join('\n    ');
    const spine = items.map((it) => '<itemref idref="' + it.id + '"/>').join('\n    ');
    const navPoints = items.map((it, i) => '<navPoint id="n' + (i + 1) + '" playOrder="' + (i + 1) +
      '"><navLabel><text>' + xmlEsc(it.title) + '</text></navLabel><content src="' + it.href + '"/></navPoint>').join('\n    ');
    files.push({ name: 'OEBPS/content.opf', data: enc('<?xml version="1.0" encoding="utf-8"?>\n<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>' +
      xmlEsc(book.title) + '</dc:title><dc:creator>' + xmlEsc(book.author || '') +
      '</dc:creator><dc:language>zh-CN</dc:language><dc:identifier id="bookid">' + uid +
      '</dc:identifier></metadata><manifest>\n    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>\n    <item id="css" href="style.css" media-type="text/css"/>\n    ' +
      manifest + '\n  </manifest><spine toc="ncx">\n    ' + spine + '\n  </spine></package>') });
    files.push({ name: 'OEBPS/toc.ncx', data: enc('<?xml version="1.0" encoding="UTF-8"?>\n<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head><meta name="dtb:uid" content="' +
      uid + '"/></head><docTitle><text>' + xmlEsc(book.title) + '</text></docTitle><navMap>\n    ' + navPoints + '\n  </navMap></ncx>') });
    return zipStore(files);
  }

  function localDir() { return DATA_DIR + '/local'; }
  function saveLocal(book) { writeJson('local/' + book.bookId + '.json', book); return book.bookId; }
  function loadLocal(id) { return readJson('local/' + id + '.json', null); }
  function listLocal() {
    const names = N.listFiles(localDir());
    return names.filter((f) => f.endsWith('.json')).map((f) => {
      const b = readJson('local/' + f, null);
      return b ? { bookId: b.bookId, title: b.title, author: b.author, chapters: (b.chapters || []).length, local: true } : null;
    }).filter(Boolean);
  }

  /* ---------------- 导出任务 ---------------- */
  const EXPORT_JOBS = new Map();
  /* ---------------- App 签名引擎：正文加速与漫画接口 ---------------- */
  const chapterCache = new Map();
  async function chapterViaEngine(bookId, itemId) {
    const key = bookId + ':' + itemId;
    if (chapterCache.has(key)) return chapterCache.get(key);
    const r = await engineCall('engineChapter', [String(bookId), String(itemId)], 90000);
    const chapter = {
      itemId: String(itemId),
      title: r.title || '',
      paragraphs: String(r.text || '').split('\n').map((s) => s.trim()).filter(Boolean),
      locked: false,
      prevItemId: '',
      nextItemId: '',
      bookName: '',
      source: 'app',
    };
    if (!chapter.paragraphs.length) throw new Error('App 接口未返回正文');
    chapterCache.set(key, chapter);
    if (chapterCache.size > 200) chapterCache.delete(chapterCache.keys().next().value);
    return chapter;
  }
  async function loadChapter(bookId, itemId) {
    let engineErr = '';
    try {
      return { chapter: await chapterViaEngine(bookId, itemId), source: 'app' };
    } catch (e) {
      engineErr = e.message || String(e);
    }
    try {
      const chapter = await W.getChapter(itemId);
      return { chapter, source: 'web', degraded: true, engineErr };
    } catch (we) {
      we.engineErr = engineErr;
      throw we;
    }
  }

  async function engineSigned(path, params, body, headers) {
    return engineCall('engineSigned', [
      String(path),
      JSON.stringify(params || {}),
      body == null ? '' : (typeof body === 'string' ? body : JSON.stringify(body)),
      JSON.stringify(headers || {}),
    ], 60000);
  }
  function findComicImages(node) {
    const urls = [];
    const push = (u) => {
      if (typeof u === 'string' && /^https?:\/\//.test(u) && !urls.includes(u)) urls.push(u);
    };
    const walk = (obj, depth) => {
      if (!obj || depth > 6) return;
      if (typeof obj === 'string') {
        if (obj.trim().startsWith('[') || obj.trim().startsWith('{')) {
          try { walk(JSON.parse(obj), depth + 1); } catch (e) { push(obj); }
        } else push(obj);
        return;
      }
      if (Array.isArray(obj)) { obj.forEach((v) => walk(v, depth + 1)); return; }
      if (typeof obj === 'object') {
        for (const k of Object.keys(obj)) {
          if (/image|img|url/i.test(k)) walk(obj[k], depth + 1);
          else if (typeof obj[k] === 'object') walk(obj[k], depth + 1);
        }
      }
    };
    walk(node, 0);
    return urls;
  }
  async function comicDetail(bookId) {
    const r = await engineSigned('/reading/bookapi/comic_tab/comic_detail/v', { book_id: bookId });
    const cd = (r.data && r.data.data && r.data.data.comic_data) || {};
    return {
      bookId: String(cd.book_id || bookId),
      title: cd.book_name || '漫画',
      author: cd.author || '',
      abstract: cd.abstract || '',
      cover: (function () {
        const cands = [cd.audio_thumb_uri, cd.thumb_uri, cd.thumb_url, cd.expand_thumb_url];
        for (const u of cands) {
          if (u && String(u).indexOf('.heic') < 0) return u;
        }
        return cd.thumb_url || cd.thumb_uri || '';
      })(),
      chapters: Number(cd.serial_count || 0),
      firstItem: cd.first_chapter_item_id || '',
      lastItem: cd.last_chapter_item_id || '',
    };
  }
  async function comicChapter(itemId, bookId) {
    const r = await engineSigned('/reading/reader/multi_full_image/v', { item_id: itemId, book_id: bookId || '' });
    const images = findComicImages((r.data && r.data.data) || r.data || {});
    return { itemId, images };
  }

  async function runExport(job) {
    try {
      const local = job.bookId.startsWith('local-') ? loadLocal(job.bookId) : null;
      let toc = local
        ? (local.chapters || []).map((c) => ({ itemId: c.itemId, title: c.title }))
        : await W.bookToc(job.bookId);
      const from = Math.max(1, job.from || 1);
      const to = job.to > 0 ? Math.min(toc.length, job.to) : toc.length;
      const list = toc.slice(from - 1, to);
      job.total = list.length;
      const chapters = [];
      for (const ch of list) {
        let text = '';
        if (local) {
          const c = (local.chapters || []).find((x) => x.itemId === ch.itemId);
          text = (c && c.text) || '';
        } else {
          try {
            const c = await loadChapter(job.bookId, ch.itemId);
            text = (c.chapter.paragraphs || []).join('\n');
          } catch (_) { text = ''; }
          if (!text) text = '（本章获取失败，可能需要在客户端登录或该章为付费内容）';
        }
        chapters.push({ title: ch.title, text });
        job.done++;
      }
      const isEpub = job.format === 'epub';
      const ext = isEpub ? '.epub' : '.txt';
      let data;
      if (isEpub) data = buildEpub({ bookId: job.bookId, title: job.name, author: '' }, chapters);
      else {
        const parts = [job.name, ''];
        for (const c of chapters) parts.push('', '='.repeat(24), c.title, '='.repeat(24), '', c.text || '');
        data = enc(parts.join('\n'));
      }
      const fileName = job.name + ext;
      const mime = isEpub ? 'application/epub+zip' : 'text/plain;charset=utf-8';
      if (String(job.dir || '').startsWith('content://')) {
        N.writeToTree(job.dir, fileName, mime, bytesToB64(data));
        job.path = job.dir + '/' + fileName;
      } else {
        const dir = job.dir || (DATA_DIR + '/exports');
        N.writeBytesBase64(dir + '/' + fileName, bytesToB64(data));
        job.path = dir + '/' + fileName;
      }
      job.state = 'done';
    } catch (e) {
      job.state = 'error';
      job.error = e.message || String(e);
    }
  }

  /* ---------------- 路由分发 ---------------- */
  async function dispatch(path, options) {
    const opt = options || {};
    let body = {};
    if (opt.body) { try { body = typeof opt.body === 'string' ? JSON.parse(opt.body) : opt.body; } catch (_) { body = {}; } }
    const q = new URLSearchParams(String(path).split('?')[1] || '');
    const route = String(path).split('?')[0];
    try {
      if (route === '/api/ping') return { ok: true };

      if (route === '/api/state') {
        if (opt.method === 'POST') { writeJson('state.json', body); return { ok: true }; }
        return { ok: true, state: readJson('state.json', {}) };
      }

      if (route === '/api/session') {
        const s = loadSession();
        if (!s.cookie) return { ok: true, loggedIn: false, name: '', avatar: '' };
        if (!s.name && !s.avatar) {
          try {
            const info = await loginWithCookie(s.cookie);
            return { ok: true, loggedIn: true, name: info.name, avatar: info.avatar };
          } catch (e) {
            if (e.invalid) {
              N.clearSession();
              return { ok: true, loggedIn: false, name: '', avatar: '', error: e.message };
            }
            return { ok: true, loggedIn: true, name: '', avatar: '', error: e.message };
          }
        }
        return { ok: true, loggedIn: true, name: s.name || '', avatar: s.avatar || '' };
      }
      if (route === '/api/login') {
        const info = await loginWithCookie(body.cookie);
        return { ok: true, name: info.name, avatar: info.avatar };
      }
      if (route === '/api/logout') {
        N.clearSession();
        return { ok: true };
      }

      if (route === '/api/search') {
        const kw = (q.get('kw') || '').trim();
        if (!kw) fail('请输入书名', '', 400);
        const r = await searchBooks(kw, Number(q.get('offset') || 0) || 0);
        return Object.assign({ ok: true }, r);
      }
      if (route === '/api/rank') return { ok: true, list: await rankBooks(12) };

      if (route === '/api/book') {
        const id = (q.get('id') || '').trim();
        if (id.startsWith('local-')) {
          const local = loadLocal(id);
          if (!local) fail('本地书不存在', '', 404);
          return { ok: true, book: { bookId: local.bookId, title: local.title, author: local.author,
            abstract: local.abstract, cover: local.cover || '', chapters: (local.chapters || []).length, local: true } };
        }
        return { ok: true, book: await W.bookInfo(id) };
      }
      if (route === '/api/toc') {
        const id = (q.get('id') || '').trim();
        if (id.startsWith('local-')) {
          const local = loadLocal(id);
          if (!local) fail('本地书不存在', '', 404);
          return { ok: true, chapters: (local.chapters || []).map((c) => ({ itemId: c.itemId, title: c.title })) };
        }
        return { ok: true, chapters: await W.bookToc(id) };
      }
      if (route === '/api/chapter') {
        const book = (q.get('book') || '').trim();
        const item = (q.get('item') || '').trim();
        if (!item) fail('缺少章节', '请从目录里选择章节', 400);
        if (!book) fail('缺少书籍 ID', '请从书籍详情页进入阅读', 400);
        if (book.startsWith('local-')) {
          const local = loadLocal(book);
          if (!local) fail('本地书不存在', '', 404);
          const ch = (local.chapters || []).find((c) => c.itemId === item) || (local.chapters || [])[Number(item)] || null;
          if (!ch) fail('章节不存在', '', 404);
          return { ok: true, chapter: { title: ch.title, text: ch.text }, source: 'local' };
        }
        try {
          const r = await loadChapter(book, item);
          return Object.assign({ ok: true, chapter: r.chapter, source: r.source, degraded: Boolean(r.degraded) },
            r.engineErr ? { engineError: r.engineErr } : {});
        } catch (e) {
          const engineHint = e.engineErr ? 'App 接口：' + e.engineErr + '；网页兜底：' + (e.message || e) : (e.message || e);
          fail('正文获取失败', engineHint + '。常见原因：设备限流、章节需登录/付费、或接口变动。', 502);
        }
      }

      if (route === '/api/engine/status') {
        return engineCall('engineStatus', [], 15000);
      }

      if (route === '/api/official-shelf') {
        return { ok: true, books: await officialShelfInfo() };
      }
      if (route === '/api/official-shelf/add') {
        await officialShelfMutation('add', body.book || body);
        return { ok: true };
      }
      if (route === '/api/official-shelf/remove') {
        await officialShelfMutation('remove', body.book || body);
        return { ok: true };
      }
      if (route === '/api/comments') {
        const r = await fetchComments((q.get('book') || '').trim(), (q.get('item') || '').trim(),
          Number(q.get('offset') || 0) || 0, Number(q.get('count') || 20) || 20);
        return Object.assign({ ok: true }, r);
      }
      if (route === '/api/comment') {
        if (!body.text || !String(body.text).trim()) fail('评论不能为空', '', 400);
        await postComment(body.bookId, body.itemId, String(body.text).trim().slice(0, 500));
        return { ok: true };
      }

      if (route === '/api/comic') {
        const id = (q.get('id') || '').trim();
        if (!id) fail('缺少漫画 ID', '', 400);
        const comic = await comicDetail(id);
        return { ok: true, comic };
      }
      if (route === '/api/comic/chapter') {
        const item = (q.get('item') || '').trim();
        const book = (q.get('book') || '').trim();
        if (!item) fail('缺少章节', '', 400);
        const data = await comicChapter(item, book);
        return Object.assign({ ok: true }, data);
      }

      if (route === '/api/export') {
        if (!body.bookId) fail('缺少书籍 ID', '', 400);
        const name = String(body.filename || 'book').replace(/[\\/:*?"<>|]/g, '_');
        const job = {
          id: 'job' + Date.now(), bookId: String(body.bookId),
          format: body.format === 'epub' ? 'epub' : 'txt',
          dir: body.dir || (DATA_DIR + '/exports'), name,
          from: Number(body.from) || 1, to: Number(body.to) || 0,
          done: 0, total: 0, state: 'running', error: '', path: '',
        };
        EXPORT_JOBS.set(job.id, job);
        runExport(job);
        return { ok: true, id: job.id };
      }
      if (route === '/api/export/status') {
        const job = EXPORT_JOBS.get(q.get('id'));
        if (!job) fail('任务不存在', '', 404);
        return { ok: true, job: {
          id: job.id, done: job.done, total: job.total,
          state: job.state, error: job.error, path: job.path,
        } };
      }
      if (route === '/api/import') {
        if (!body.path || typeof body.path !== 'string') fail('缺少文件路径', '', 400);
        const res = N.importFile(body.path, body.cap);
        if (!res) fail('未授权的文件路径', '请通过客户端的导入对话框选择文件', 403);
        const lower = String(res.name || '').toLowerCase();
        let book;
        if (lower.endsWith('.epub')) {
          const r = parseEpub(res.files || {});
          book = { title: r.title, author: r.author, chapters: r.chapters, abstract: '本地导入（EPUB）' };
        } else if (lower.endsWith('.txt')) {
          const text = dec(b64ToBytes(res.b64 || ''));
          book = { title: res.name.replace(/\.txt$/i, ''), author: '', chapters: splitTxt(text), abstract: '本地导入（TXT）' };
        } else fail('仅支持 TXT / EPUB 文件', '', 400);
        const id = 'local-' + Date.now().toString(36);
        const full = {
          bookId: id, title: book.title, author: book.author, abstract: book.abstract,
          cover: '', local: true,
          chapters: book.chapters.map((c, i) => ({ itemId: 'c' + (i + 1), title: c.title, text: c.text })),
        };
        saveLocal(full);
        return { ok: true, book: { bookId: id, title: full.title, author: full.author, abstract: full.abstract,
          cover: '', chapters: full.chapters.length, local: true } };
      }
      if (route === '/api/local') return { ok: true, books: listLocal() };
      if (route === '/api/book/save-cover') {
        const ok = N.downloadCover(String(body.url || ''), String(body.path || ''), body.cap);
        if (!ok) fail('封面保存失败', '仅允许番茄官方图片链接，且需通过“下载封面”对话框选择位置', 400);
        return { ok: true, path: body.path };
      }
      if (route === '/api/tts') return { ok: false, error: '安卓端使用系统语音朗读', hint: '无需在线语音' };

      fail('未知接口：' + route, '', 404);
    } catch (e) {
      return { ok: false, error: e.message || String(e), hint: e.hint || '' };
    }
  }

  global.FQAndroidApi = { dispatch, DATA_DIR };
})(window);
