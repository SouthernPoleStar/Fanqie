'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');

const fq = require('../src/fanqie');
const lib = require('./export');
const ttsOnline = require('./tts-online');
const { Store } = require('../src/store');
const { Engine } = require('../src/engine');

const ROOT = path.join(__dirname, '..');
const UI_DIR = path.join(ROOT, 'ui');
const PORT = Number(process.argv[2]) || 17866;
const TOKEN = process.env.FQ_TOKEN || '';
const SELF_ORIGIN = 'http://127.0.0.1:' + PORT;

// 安全修复：
// 1) Origin/Referer 不再"空值放行 + 前缀匹配"（前者可被任意本地页面/进程利用，
//    后者可被 http://127.0.0.1:PORT.evil.com 之类绕过）。改为用 URL 解析后精确比较。
// 2) token 不再明文注入页面 window.__FQ_TOKEN__；改为服务端下发 HttpOnly Cookie，
//    JS 读不到，浏览器同源请求自动携带。
// 3) 敏感比较用 timingSafeEqual 做恒定时间比较。

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function cookies(req) {
  const out = {};
  const raw = req.headers['cookie'] || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) {
      try { out[k] = decodeURIComponent(v); } catch (e) { out[k] = v; }
    }
  }
  return out;
}

function sameOrigin(v) {
  if (!v || typeof v !== 'string') return false;
  try {
    return new URL(v).origin === SELF_ORIGIN;
  } catch (e) {
    return false;
  }
}

function headerTokenAllowed(req) {
  if (!TOKEN) return true;
  return safeEqual(req.headers['x-fq-token'] || '', TOKEN);
}

function cookieTokenAllowed(req) {
  if (!TOKEN) return true;
  return safeEqual(cookies(req)['fq_token'] || '', TOKEN);
}

function originAllowed(req) {
  if (!TOKEN) return true; // 兼容手动起服务调试（无 token 时不启用鉴权）
  // 宿主进程通过 X-FQ-Token 请求头携带随机令牌。页面 JS 已无法读取明文 token，
  // 能正确设置该头的只有本地客户端进程本身，属于可信调用（如启动健康检查 /api/ping、
  // 登录回调 /api/login）。这类 HttpWebRequest 天然不带 Origin/Referer，直接放行，
  // 否则会把自己的宿主挡在门外导致启动失败黑屏。
  if (headerTokenAllowed(req)) return true;
  // 浏览器侧只能靠 HttpOnly Cookie 携带令牌。这类请求必须严格校验来源，
  // 防 DNS rebinding / 跨站页面借用本地服务。
  const origin = req.headers['origin'];
  const referer = req.headers['referer'];
  if (origin === undefined && referer === undefined) return false;
  if (origin !== undefined && !sameOrigin(origin)) return false;
  if (referer !== undefined && !sameOrigin(referer)) return false;
  return true;
}

function tokenAllowed(req) {
  if (!TOKEN) return true;
  return headerTokenAllowed(req) || cookieTokenAllowed(req);
}

// 文件对话框能力令牌（纵深防御）：host 与 server 共享一个启动期随机密钥 FQ_PICK_SECRET。
// 用户通过原生文件对话框选中路径后，host 用该密钥对 "nonce|expires|op|path" 做 HMAC-SHA256，
// 把签名交给页面；页面调用 import/save-cover 时必须携带。攻击者无法凭空构造 path 的签名。
// 签名一次性使用（nonce 去重）+ 短时过期，防止重放。
const PICK_SECRET = process.env.FQ_PICK_SECRET || '';
const usedCaps = new Set();
function verifyPickCap(cap, filePath, op) {
  if (!TOKEN) return true; // 无 token 的调试模式不做能力校验
  if (!PICK_SECRET) return false; // 客户端未注入密钥：拒绝（fail-closed）
  if (!cap || typeof cap !== 'object') return false;
  const { nonce, expires, sig } = cap;
  if (!nonce || !expires || !sig || typeof filePath !== 'string') return false;
  if (!/^\d+$/.test(String(expires)) || Number(expires) < Date.now()) return false;
  if (usedCaps.has(nonce)) return false; // 防重放
  const data = nonce + '|' + expires + '|' + op + '|' + filePath;
  const expect = crypto.createHmac('sha256', PICK_SECRET).update(data, 'utf8').digest('hex');
  if (!safeEqual(sig, expect)) return false;
  usedCaps.add(nonce);
  if (usedCaps.size > 1000) usedCaps.clear(); // 简单限幅
  return true;
}

// 封面图 URL 白名单：仅允许官方图片域，杜绝 SSRF 打到内网/任意主机
function coverUrlAllowed(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return h.endsWith('.fqnovelpic.com') || h === 'fqnovelpic.com' ||
           h === 'fanqienovel.com' || h.endsWith('.fanqienovel.com');
  } catch (e) {
    return false;
  }
}

const DATA_DIR = process.env.FQ_DATA_DIR || path.join(ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const store = new Store(DATA_DIR);

/* ---------------- 登录态 / 评论 ---------------- */

const SESSION_FILE = path.join(DATA_DIR, 'session.json');
const SESSION_BLOB = path.join(DATA_DIR, 'session.bin');
let memoryCookie = process.env.FQ_COOKIE || '';

function loadSession() {
  let meta = {};
  try {
    meta = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
  } catch (e) {
    meta = {};
  }
  return { cookie: memoryCookie || '', name: meta.name || '', avatar: meta.avatar || '', userId: meta.userId || '' };
}

function saveSession(s) {
  const meta = { name: s.name || '', avatar: s.avatar || '', userId: s.userId || '', at: Date.now() };
  fs.writeFileSync(SESSION_FILE, JSON.stringify(meta, null, 2), 'utf8');
}

function clearSession() {
  memoryCookie = '';
  try { fs.unlinkSync(SESSION_FILE); } catch (e) { /* ignore */ }
  try { fs.unlinkSync(SESSION_BLOB); } catch (e) { /* ignore */ }
}

function userInfoFrom(data) {
  const d = data || {};
  const u = d.user_info || d.userInfo || d;
  return {
    name: u.user_name || u.name || u.screen_name || u.nickname || '已登录',
    avatar: u.user_avatar || u.avatar_url || u.avatar_uri || '',
    userId: String(u.user_id || u.uid || ''),
  };
}

async function loginWithCookie(cookie) {
  if (!cookie || cookie.length < 8) throw new Error('登录信息为空');
  const res = await fq.httpGet('https://fanqienovel.com/api/user/info', {
    headers: { Accept: 'application/json', Cookie: cookie, Referer: 'https://fanqienovel.com/' },
  });
  let json;
  try {
    json = JSON.parse(res.body);
  } catch (e) {
    throw new Error('登录校验失败');
  }
  if (json.code !== 0 && json.code !== '0') {
    throw new Error(json.message || '登录状态无效');
  }
  const info = userInfoFrom(json.data);
  memoryCookie = cookie;
  saveSession({ name: info.name, avatar: info.avatar, userId: info.userId });
  return info;
}

function mapComment(c) {
  const u = c.user_info || {};
  return {
    id: String(c.comment_id || ''),
    user: u.user_name || '书友',
    avatar: u.user_avatar || '',
    isAuthor: !!u.is_author,
    text: c.text || '',
    likes: Number(c.digg_count || 0),
    replies: Number(c.reply_count || 0),
    score: Number(c.score || 0),
    time: Number(c.create_timestamp || 0),
    itemId: String(c.item_id || ''),
    replyList: (c.reply_list || []).slice(0, 3).map((r) => ({
      user: (r.user_info || {}).user_name || '书友',
      text: r.text || '',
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
  const res = await fq.httpGet(url, { headers });
  const json = JSON.parse(res.body);
  if (json.code !== 0 && json.code !== '0') throw new Error(json.message || '评论加载失败');
  const d = json.data || {};
  const list = (d.comment || d.comments || []).map(mapComment);
  return {
    list,
    hasMore: Boolean(d.has_more),
    nextOffset: Number(d.next_offset || offset + list.length),
    total: Number(d.comment_cnt || 0),
  };
}

async function postComment(bookId, itemId, text) {
  const session = loadSession();
  if (!session.cookie) throw new Error('请先登录');
  const body = {
    book_id: String(bookId),
    item_id: String(itemId || ''),
    text: String(text),
    comment_type: 0,
  };
  const res = await fq.httpPost('https://fanqienovel.com/reading/ugc/novel_comment/book/v1/?aid=1967', body, {
    headers: {
      Cookie: session.cookie,
      Referer: itemId ? `https://fanqienovel.com/reader/${itemId}` : `https://fanqienovel.com/page/${bookId}`,
      Origin: 'https://fanqienovel.com',
    },
  });
  let json = null;
  try {
    json = JSON.parse(res.body);
  } catch (e) {
    /* ignore */
  }
  if (!json) throw new Error('发送失败（接口无响应）');
  if (json.code !== 0 && json.code !== '0') {
    throw new Error(json.message || '发送失败');
  }
  return true;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function send(res, status, body, type) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': type || 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

function sendJson(res, obj, status = 200) {
  send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8');
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 4 * 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        resolve({});
      }
    });
  });
}

/* ---------------- 搜索 ---------------- */

const WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * 番茄「番外 SDK」公开搜索接口（POf-L/Fanqie-novel-Downloader 使用的同款）
 * 无需签名，返回结构化结果：书名/作者/简介/封面/评分/分类
 */
function fixCover(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    if (/bytecdn\.cn$/.test(u.hostname) || /byteimg\.com$/.test(u.hostname)) {
      u.hostname = 'p3-novel.byteimg.com';
    }
    return u.toString();
  } catch (e) {
    return url;
  }
}

async function sdkSearch(keyword, offset = 0) {
  const url =
    'https://api-sinfonlinea.fanqiesdk.com/api/novel/channel/homepage/search/search/v1/' +
    '?aid=1967&q=' +
    encodeURIComponent(keyword) +
    '&offset=' +
    offset;
  const res = await fq.httpGet(url, {
    headers: { 'User-Agent': WEB_UA, Accept: 'application/json', Referer: 'https://fanqienovel.com/' },
  });
  if (res.status !== 200 || !res.body) throw new Error('搜索接口无响应');
  const json = JSON.parse(res.body);
  if (json.code !== 0) throw new Error(json.message || '搜索失败');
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
  return { list, hasMore: Boolean(data.has_more), nextOffset: data.offset || offset + list.length };
}

async function bingSearch(keyword) {
  const q = encodeURIComponent(keyword + ' site:fanqienovel.com');
  const res = await fq.httpGet('https://cn.bing.com/search?q=' + q, {
    headers: { Accept: 'text/html,application/xhtml+xml', Referer: 'https://cn.bing.com/' },
  });
  const html = res.body || '';
  const ids = [];
  const re = /https?:\/\/fanqienovel\.com\/page\/(\d{10,25})/g;
  let m;
  while ((m = re.exec(html))) {
    if (!ids.includes(m[1])) ids.push(m[1]);
  }
  return ids.slice(0, 12);
}

async function searchBooks(keyword, offset = 0) {
  try {
    return await sdkSearch(keyword, offset);
  } catch (e) {
    // 兜底：Bing 站内检索（只在首页搜索时）
    if (offset > 0) return { list: [], hasMore: false, nextOffset: offset };
    const ids = await bingSearch(keyword);
    const list = [];
    for (const id of ids) {
      try {
        const info = await fq.bookInfo(id);
        if (info && info.title) list.push(info);
      } catch (err) {
        /* 忽略单本失败 */
      }
    }
    return { list, hasMore: false, nextOffset: list.length };
  }
}

/* ---------------- 榜单（发现页兜底） ---------------- */

let rankCache = { at: 0, books: [] };

async function rankBooks(limit = 12) {
  if (Date.now() - rankCache.at < 10 * 60 * 1000 && rankCache.books.length) return rankCache.books;

  // 番茄巅峰榜：首页「番茄巅峰榜」模块（根据作品好评、人气、互动等综合得分排行）
  // 用的是官网前端自身的接口 /api/author/misc/top_book_list/v1/，返回的就是该模块 TOP30
  try {
    const res = await fq.httpGet('https://fanqienovel.com/api/author/misc/top_book_list/v1/', {
      headers: { Accept: 'application/json', Referer: 'https://fanqienovel.com/' },
    });
    const j = JSON.parse(res.body);
    const list = (j.book_list || []).slice(0, limit);
    const books = list.map((b) => ({
      bookId: String(b.book_id || ''),
      title: b.book_name || '',
      author: b.author || '',
      cover: fixCover(b.thumb_url || ''),
      category: b.category || '',
      words: Number(b.word_number) || 0,
      score: b.rank_score || '',
      abstract: b.abstract || '',
    })).filter((b) => b.bookId && b.title);
    if (books.length) {
      rankCache = { at: Date.now(), books };
      return books;
    }
  } catch (e) {
    /* 落到网页兜底 */
  }

  const res = await fq.httpGet('https://fanqienovel.com/rank');
  const ids = [];
  const re = /\/page\/(\d{10,25})/g;
  let m;
  while ((m = re.exec(res.body || ''))) {
    if (!ids.includes(m[1])) ids.push(m[1]);
  }
  const books = [];
  for (const id of ids.slice(0, limit)) {
    try {
      const info = await fq.bookInfo(id);
      if (info && info.title) books.push(info);
    } catch (e) {
      /* ignore */
    }
  }
  rankCache = { at: Date.now(), books };
  return books;
}

/* ---------------- 官方 App 接口（Python 引擎） ---------------- */

let engine = null;
let engineFailed = false;

function getEngine() {
  if (engineFailed) return null;
  if (engine) return engine;
  const python = process.env.FQ_PYTHON || path.join(ROOT, 'python', 'python.exe');
  const bridge = path.join(ROOT, 'engine', 'bridge.py');
  if (!fs.existsSync(python) || !fs.existsSync(bridge)) {
    engineFailed = true;
    return null;
  }
  engine = new Engine({
    python,
    bridge,
    dataDir: path.join(DATA_DIR, 'engine'),
    onLog: (line) => console.log(line),
  });
  engine.start().catch(() => {});
  return engine;
}

const chapterCache = new Map();

async function chapterViaEngine(bookId, itemId) {
  const eng = getEngine();
  if (!eng) return null;
  const key = bookId + ':' + itemId;
  if (chapterCache.has(key)) return chapterCache.get(key);
  try {
    const res = await eng.chapter(bookId, itemId);
    const chapter = {
      itemId: String(itemId),
      title: res.title || '',
      paragraphs: String(res.text || '')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
      locked: false,
      prevItemId: '',
      nextItemId: '',
      bookName: '',
      source: 'app',
    };
    chapterCache.set(key, chapter);
    if (chapterCache.size > 200) chapterCache.delete(chapterCache.keys().next().value);
    return chapter;
  } catch (e) {
    console.log('[engine] chapter failed: ' + e.message);
    return null;
  }
}

/* ---------------- 漫画（App 接口，需签名） ---------------- */

async function engineSigned(path, params, body, headers) {
  const eng = getEngine();
  if (!eng) throw new Error('引擎不可用');
  await eng.start();
  return eng.request('signed', { path, params: params || {}, body: body, headers: headers || {} }, 60000);
}

const SHELF_QUERY = 'aid=1967&iid=0&version_code=57700&update_version_code=57700';

function shelfHeaders(session, withOrigin) {
  const h = {
    Accept: 'application/json',
    Cookie: session.cookie,
    Referer: 'https://fanqienovel.com/',
  };
  if (withOrigin) h.Origin = 'https://fanqienovel.com';
  return h;
}

function parseShelfResponse(body) {
  let json;
  try { json = JSON.parse(body || '{}'); } catch (e) { throw new Error('官方书架返回异常'); }
  const code = Number(json.code);
  if (code === 101119 || code === 101108 || code === -1 || (json.message && /登录/.test(json.message))) {
    throw new Error('请先登录番茄账号（登录状态可能已过期）');
  }
  if (code !== 0) throw new Error(json.message || ('官方书架接口失败（' + code + '）'));
  return json;
}

function normalizeShelfEntry(row, groups) {
  const r = row || {};
  const id = String(r.book_id || r.bookId || '').trim();
  if (!id) return null;
  const type = Number(r.book_type || r.bookType || 0) || 0;
  if (type !== 0) return null; // 小说书架只展示阅读类，听书/短剧不混进来
  const groupId = String(r.group_id || r.groupId || '');
  return {
    bookId: id,
    title: r.book_name || r.bookName || r.title || '',
    author: r.author || r.author_name || r.authorName || '',
    cover: r.thumb_url || r.thumbUrl || r.thumb_uri || r.thumbUri || '',
    category: r.category_name || r.category || r.categoryName || '',
    words: Number(r.word_number || r.wordNumber || 0) || 0,
    score: r.score || '',
    lastItemId: String(r.last_chapter_item_id || r.lastChapterItemId || r.item_id || r.itemId || ''),
    groupId,
    groupName: r.group_name || r.groupName || (groups && groups[groupId]) || '',
    addShelfTime: Number(r.add_shelf_time || r.addShelfTime || 0) || 0,
    official: true,
  };
}

function shelfMetaFromDetail(row) {
  const r = row || {};
  const id = String(r.book_id || r.bookId || '');
  if (!id) return null;
  return {
    bookId: id,
    title: r.book_name || r.bookName || r.title || '',
    author: r.author || r.author_name || r.authorName || '',
    cover: r.thumb_url || r.thumbUrl || r.thumb_uri || r.thumbUri || '',
    category: r.category || r.category_name || r.categoryName || '',
    words: Number(r.word_number || r.wordNumber || 0) || 0,
    score: r.score || '',
  };
}

async function hydrateShelfBooks(session, entries) {
  const headers = shelfHeaders(session, true);
  const meta = {};
  const ids = entries.map((e) => e.bookId);

  // 批量取详情（社区实测接口，分批 50）
  for (let i = 0; i < entries.length; i += 50) {
    const chunk = entries.slice(i, i + 50);
    try {
      const res = await fq.httpPost(
        'https://fanqienovel.com/api/bookshelf/multidetail',
        { books: chunk.map((e) => ({ book_id: e.bookId, item_id: e.lastItemId || '' })) },
        { headers, timeout: 20000 }
      );
      const json = parseShelfResponse(res.body);
      const list = (json.data && (json.data.detail_list || json.data.detailList)) || [];
      for (const row of list) {
        const m = shelfMetaFromDetail(row);
        if (m && m.title) meta[m.bookId] = m;
      }
    } catch (e) {
      if (/登录/.test(e.message)) throw e;
      console.log('[shelf] multidetail failed: ' + e.message);
    }
  }

  // 缺元数据的再用 simple/info 兜底
  const missing = ids.filter((id) => !meta[id] || !meta[id].title);
  if (missing.length) {
    try {
      const res = await fq.httpPost(
        'https://fanqienovel.com/api/book/simple/info',
        { book_ids: missing },
        { headers, timeout: 20000 }
      );
      const json = parseShelfResponse(res.body);
      const list = (json.data && (json.data.bookList || json.data.book_list)) || [];
      for (const row of list) {
        const m = shelfMetaFromDetail(row);
        if (m && m.title) meta[m.bookId] = m;
      }
    } catch (e) {
      if (/登录/.test(e.message)) throw e;
      console.log('[shelf] simple info failed: ' + e.message);
    }
  }

  return entries.map((e) => {
    const m = meta[e.bookId] || {};
    return {
      ...e,
      title: m.title || e.title || ('书籍 ' + e.bookId.slice(-6)),
      author: m.author || e.author || '',
      cover: fixCover(m.cover || e.cover || ''),
      category: m.category || e.category || '',
      words: m.words || e.words || 0,
      score: m.score || e.score || '',
    };
  });
}

async function officialShelfInfo() {
  const session = loadSession();
  if (!session.cookie) throw new Error('请先登录番茄账号');
  const res = await fq.httpGet(
    'https://fanqienovel.com/reading/bookapi/bookshelf/info/v:version/?' + SHELF_QUERY,
    { headers: shelfHeaders(session, false), timeout: 20000 }
  );
  const json = parseShelfResponse(res.body);
  const data = json.data || {};
  const groups = {};
  const groupRows = Array.isArray(data.group_data) ? data.group_data : (Array.isArray(data.groupData) ? data.groupData : []);
  for (const g of groupRows) groups[String(g.id || g.group_id || '')] = g.name || g.group_name || '';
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
  if (!session.cookie) throw new Error('请先登录番茄账号');
  const id = String(book.bookId || book.book_id || '').trim();
  if (!id) throw new Error('缺少书籍 ID');
  const item = {
    asterisked: false,
    modify_time: Date.now(),
    book_type: 0,
    book_id: id,
  };
  if (kind !== 'add') item.remove_type = 1;
  const payload = kind === 'add'
    ? { identify_data: [item], add_book_source: 0 }
    : { identify_data: [item] };
  const res = await fq.httpPost(
    'https://fanqienovel.com/reading/bookapi/bookshelf/' + (kind === 'add' ? 'add' : 'delete') + '/v:version/?' + SHELF_QUERY,
    payload,
    { headers: shelfHeaders(session, true), timeout: 20000 }
  );
  const json = parseShelfResponse(res.body);
  return json;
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

/* ---------------- 导出任务 ---------------- */

const EXPORT_JOBS = new Map();

async function runExport(job) {
  let toc = [];
  if (job.bookId.startsWith('local-')) {
    const local = lib.loadLocal(DATA_DIR, job.bookId);
    toc = (local.chapters || []).map((c) => ({ itemId: c.itemId, title: c.title }));
  } else {
    toc = await fq.bookToc(job.bookId);
  }
  const from = Math.max(1, job.from);
  const to = job.to > 0 ? Math.min(toc.length, job.to) : toc.length;
  const list = toc.slice(from - 1, to);
  job.total = list.length;

  const chapters = [];
  for (const ch of list) {
    let text = '';
    if (job.bookId.startsWith('local-')) {
      const local = lib.loadLocal(DATA_DIR, job.bookId);
      const c = (local.chapters || []).find((x) => x.itemId === ch.itemId);
      text = (c && c.text) || '';
    } else {
      try {
        const c = await chapterViaEngine(job.bookId, ch.itemId);
        text = c ? (c.paragraphs ? c.paragraphs.join('\n') : (c.text || '')) : '';
      } catch (e) { text = ''; }
      if (!text) {
        try {
          const c2 = await fq.getChapter(ch.itemId, DATA_DIR);
          text = c2 ? (c2.paragraphs ? c2.paragraphs.join('\n') : (c2.text || '')) : '';
        } catch (e2) { text = ''; }
      }
      if (!text) text = '（本章获取失败，可能需要在客户端登录或该章为付费内容）';
    }
    chapters.push({ title: ch.title, text });
    job.done++;
  }

  fs.mkdirSync(job.dir, { recursive: true });
  if (job.format === 'epub') {
    const buf = lib.buildEpub({ bookId: job.bookId, title: job.name, author: '' }, chapters);
    job.path = path.join(job.dir, job.name + '.epub');
    fs.writeFileSync(job.path, buf);
  } else {
    const parts = [job.name, ''];
    for (const c of chapters) {
      parts.push('', '='.repeat(24), c.title, '='.repeat(24), '', c.text || '');
    }
    job.path = path.join(job.dir, job.name + '.txt');
    fs.writeFileSync(job.path, parts.join('\n'), 'utf8');
  }
  job.state = 'done';
}

/* ---------------- 路由 ---------------- */

const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);
  const pathname = decodeURIComponent(parsed.pathname || '/');

  if (pathname.indexOf('/api/') === 0) {
    if (!originAllowed(req)) return sendJson(res, { ok: false, error: '来源校验失败', hint: '请通过客户端打开，不要从其他网页访问本地服务' }, 403);
    if (!tokenAllowed(req)) return sendJson(res, { ok: false, error: '缺少访问令牌', hint: '本地服务已启用随机令牌保护，请重启客户端' }, 403);
  }

  try {
    if (pathname === '/api/ping') return sendJson(res, { ok: true });

    if (pathname === '/api/search') {
      const kw = (parsed.query.kw || '').trim();
      const offset = Number(parsed.query.offset || 0) || 0;
      if (!kw) return sendJson(res, { ok: false, error: '请输入书名' }, 400);
      const result = await searchBooks(kw, offset);
      return sendJson(res, {
        ok: true,
        list: result.list,
        hasMore: result.hasMore,
        nextOffset: result.nextOffset,
      });
    }

    if (pathname === '/api/rank') {
      const books = await rankBooks(12);
      return sendJson(res, { ok: true, list: books });
    }

    if (pathname === '/api/book' && String(parsed.query.id || '').startsWith('local-')) {
      const local = lib.loadLocal(DATA_DIR, String(parsed.query.id));
      if (!local) return sendJson(res, { ok: false, error: '本地书不存在' }, 404);
      return sendJson(res, { ok: true, book: { bookId: local.bookId, title: local.title, author: local.author, abstract: local.abstract, cover: local.cover || '', chapters: (local.chapters || []).length, local: true } });
    }

    if (pathname === '/api/book') {      const id = (parsed.query.id || '').trim();
      const info = await fq.bookInfo(id);
      return sendJson(res, { ok: true, book: info });
    }

    if (pathname === '/api/toc') {
      const id = (parsed.query.id || '').trim();
      const chapters = await fq.bookToc(id);
      return sendJson(res, { ok: true, chapters });
    }

    if (pathname === '/api/chapter' && String(parsed.query.book || '').startsWith('local-')) {
      const local = lib.loadLocal(DATA_DIR, String(parsed.query.book));
      if (!local) return sendJson(res, { ok: false, error: '本地书不存在' }, 404);
      const ch = (local.chapters || []).find((c) => c.itemId === parsed.query.item) || (local.chapters || [])[Number(parsed.query.item)] || null;
      if (!ch) return sendJson(res, { ok: false, error: '章节不存在' }, 404);
      return sendJson(res, { ok: true, chapter: { title: ch.title, text: ch.text }, source: 'local' });
    }

    if (pathname === '/api/toc' && String(parsed.query.id || '').startsWith('local-')) {
      const local = lib.loadLocal(DATA_DIR, String(parsed.query.id));
      if (!local) return sendJson(res, { ok: false, error: '本地书不存在' }, 404);
      return sendJson(res, { ok: true, chapters: (local.chapters || []).map((c) => ({ itemId: c.itemId, title: c.title })) });
    }

    if (pathname === '/api/chapter') {
      const item = (parsed.query.item || '').trim();
      const book = (parsed.query.book || '').trim();
      if (!item) return sendJson(res, { ok: false, error: '缺少章节', hint: '请从目录里选择章节' }, 400);
      if (!book) return sendJson(res, { ok: false, error: '缺少书籍 ID', hint: '请从书籍详情页进入阅读' }, 400);

      let engineErr = '引擎未返回内容';
      try {
        const fast = await chapterViaEngine(book, item);
        if (fast) return sendJson(res, { ok: true, chapter: fast, source: 'engine' });
      } catch (e) {
        engineErr = e.message || String(e);
      }

      try {
        const chapter = await fq.getChapter(item, DATA_DIR);
        return sendJson(res, { ok: true, chapter, source: 'web', degraded: true });
      } catch (e) {
        return sendJson(res, {
          ok: false,
          error: '正文获取失败',
          hint: 'App 接口：' + engineErr + '；网页兜底：' + (e.message || e) + '。常见原因：设备被限流（等 30 秒重试）、章节需登录/付费、或接口变动。',
        }, 502);
      }
    }

    if (pathname === '/api/official-shelf') {
      try {
        const books = await officialShelfInfo();
        return sendJson(res, { ok: true, books });
      } catch (e) {
        const status = /登录/.test(e.message) ? 401 : 502;
        return sendJson(res, { ok: false, error: e.message, hint: status === 401 ? '请先登录番茄账号' : '官方书架接口暂时不可用，请稍后重试' }, status);
      }
    }

    if (pathname === '/api/official-shelf/add' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        await officialShelfMutation('add', body.book || body);
        return sendJson(res, { ok: true });
      } catch (e) {
        const status = /登录/.test(e.message) ? 401 : 502;
        return sendJson(res, { ok: false, error: e.message, hint: status === 401 ? '请先登录番茄账号' : '加入官方书架失败，请稍后重试' }, status);
      }
    }

    if (pathname === '/api/official-shelf/remove' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        await officialShelfMutation('remove', body.book || body);
        return sendJson(res, { ok: true });
      } catch (e) {
        const status = /登录/.test(e.message) ? 401 : 502;
        return sendJson(res, { ok: false, error: e.message, hint: status === 401 ? '请先登录番茄账号' : '移出官方书架失败，请稍后重试' }, status);
      }
    }

    if (pathname === '/api/session') {
      const s = loadSession();
      return sendJson(res, { ok: true, loggedIn: Boolean(s.cookie), name: s.name || '', avatar: s.avatar || '' });
    }

    if (pathname === '/api/login') {
      const body = await readBody(req);
      if (!body.cookie) return sendJson(res, { ok: false, error: '缺少登录信息' }, 400);
      const info = await loginWithCookie(body.cookie);
      return sendJson(res, { ok: true, name: info.name, avatar: info.avatar });
    }

    if (pathname === '/api/logout') {
      clearSession();
      return sendJson(res, { ok: true });
    }

    if (pathname === '/api/comments') {
      const book = (parsed.query.book || '').trim();
      const item = (parsed.query.item || '').trim();
      const offset = Number(parsed.query.offset || 0) || 0;
      const count = Number(parsed.query.count || 20) || 20;
      if (!book) return sendJson(res, { ok: false, error: '缺少书籍' }, 400);
      const data = await fetchComments(book, item, offset, count);
      return sendJson(res, { ok: true, ...data });
    }

    if (pathname === '/api/comment' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.text || !String(body.text).trim()) {
        return sendJson(res, { ok: false, error: '评论不能为空' }, 400);
      }
      await postComment(body.bookId, body.itemId, String(body.text).trim().slice(0, 500));
      return sendJson(res, { ok: true });
    }

    if (pathname === '/api/comic') {
      const id = (parsed.query.id || '').trim();
      if (!id) return sendJson(res, { ok: false, error: '缺少漫画 ID' }, 400);
      const comic = await comicDetail(id);
      return sendJson(res, { ok: true, comic });
    }

    if (pathname === '/api/comic/chapter') {
      const item = (parsed.query.item || '').trim();
      const book = (parsed.query.book || '').trim();
      if (!item) return sendJson(res, { ok: false, error: '缺少章节' }, 400);
      const data = await comicChapter(item, book);
      return sendJson(res, { ok: true, ...data });
    }

    /* ---------------- 导出 / 导入 / 本地书 ---------------- */

    if (pathname === '/api/export' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.bookId) return sendJson(res, { ok: false, error: '缺少书籍 ID' }, 400);
      const dir = body.dir || path.join(DATA_DIR, 'exports');
      const name = String(body.filename || 'book').replace(/[\\/:*?"<>|]/g, '_');
      const job = {
        id: 'job' + Date.now(),
        bookId: String(body.bookId),
        format: body.format === 'epub' ? 'epub' : 'txt',
        dir, name,
        from: Number(body.from) || 1,
        to: Number(body.to) || 0,
        comments: Boolean(body.comments),
        done: 0, total: 0, state: 'running', error: '', path: '',
      };
      EXPORT_JOBS.set(job.id, job);
      runExport(job).catch((e) => { job.state = 'error'; job.error = e.message; });
      return sendJson(res, { ok: true, id: job.id });
    }

    if (pathname === '/api/export/status') {
      const job = EXPORT_JOBS.get(parsed.query.id);
      if (!job) return sendJson(res, { ok: false, error: '任务不存在' }, 404);
      return sendJson(res, { ok: true, job: { id: job.id, done: job.done, total: job.total, state: job.state, error: job.error, path: job.path } });
    }

    if (pathname === '/api/import' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.path || typeof body.path !== 'string') return sendJson(res, { ok: false, error: '缺少文件路径' }, 400);
      // 必须来自用户通过原生「打开文件」对话框的真实选择（带 server 可验证的签名）
      if (!verifyPickCap(body.cap, body.path, 'import')) {
        return sendJson(res, { ok: false, error: '未授权的文件路径', hint: '请通过客户端的“导入”对话框选择文件' }, 403);
      }
      const ext = path.extname(body.path).toLowerCase();
      if (ext !== '.txt' && ext !== '.epub') {
        return sendJson(res, { ok: false, error: '仅支持 TXT / EPUB 文件' }, 400);
      }
      try {
        const st = fs.statSync(body.path);
        if (!st.isFile() || st.size > 200 * 1024 * 1024) {
          return sendJson(res, { ok: false, error: '文件不存在或过大（上限 200MB）' }, 400);
        }
        const buf = fs.readFileSync(body.path);
        let book;
        if (ext === '.epub') {
          const r = lib.parseEpub(buf);
          book = { title: r.title, author: r.author, chapters: r.chapters, abstract: '本地导入（EPUB）' };
        } else {
          const text = buf.toString('utf8');
          book = { title: path.basename(body.path, ext), author: '', chapters: lib.splitTxt(text), abstract: '本地导入（TXT）' };
        }
        const id = 'local-' + Date.now().toString(36);
        const full = {
          bookId: id, title: book.title, author: book.author, abstract: book.abstract,
          cover: '', local: true,
          chapters: book.chapters.map((c, i) => ({ itemId: 'c' + (i + 1), title: c.title, text: c.text })),
        };
        lib.saveLocal(DATA_DIR, full);
        return sendJson(res, { ok: true, book: { bookId: id, title: full.title, author: full.author, abstract: full.abstract, cover: '', chapters: full.chapters.length, local: true } });
      } catch (e) {
        return sendJson(res, { ok: false, error: '导入失败', hint: e.message }, 400);
      }
    }

    if (pathname === '/api/local') {
      return sendJson(res, { ok: true, books: lib.listLocal(DATA_DIR) });
    }

    if (pathname === '/api/book/save-cover' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.path || typeof body.path !== 'string') return sendJson(res, { ok: false, error: '缺少保存路径' }, 400);
      // 保存路径必须来自用户通过原生「另存为」对话框的真实选择
      if (!verifyPickCap(body.cap, body.path, 'cover')) {
        return sendJson(res, { ok: false, error: '未授权的保存路径', hint: '请通过客户端的“下载封面”对话框选择位置' }, 403);
      }
      // URL 必须是官方图片域的 https 地址，杜绝 SSRF
      if (!coverUrlAllowed(body.url)) {
        return sendJson(res, { ok: false, error: '非法的图片地址', hint: '仅允许番茄官方图片链接' }, 400);
      }
      try {
        const r = await fq.httpGet(body.url, { headers: { Referer: 'https://fanqienovel.com/' } });
        const buf = r.buffer || Buffer.from(r.body || '', 'utf8');
        // 内容必须是真实图片（JPEG/PNG/WebP/GIF 魔数），且大小合理
        const isImage = (buf.length >= 12 && (
          (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ||
          (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ||
          (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') ||
          buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a'
        ));
        if (!isImage || buf.length > 20 * 1024 * 1024) {
          return sendJson(res, { ok: false, error: '图片内容校验失败' }, 400);
        }
        fs.writeFileSync(body.path, buf);
        return sendJson(res, { ok: true, path: body.path });
      } catch (e) {
        return sendJson(res, { ok: false, error: '封面保存失败', hint: e.message }, 400);
      }
    }

    if (pathname === '/api/tts') {
      const text = String(parsed.query.text || '').slice(0, 1200);
      const rate = Number(parsed.query.rate) || 1;
      if (!text) return sendJson(res, { ok: false, error: '空文本' }, 400);
      try {
        const buf = await ttsOnline.synthesize(text, rate);
        res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
        res.end(buf);
      } catch (e) {
        sendJson(res, { ok: false, error: '在线语音失败', hint: e.message }, 502);
      }
      return;
    }

    if (pathname === '/api/state') {
      if (req.method === 'POST') {
        const body = await readBody(req);
        store.save(body);
        return sendJson(res, { ok: true });
      }
      return sendJson(res, { ok: true, state: store.load() });
    }

    /* 静态文件 */
    let filePath = pathname === '/' ? '/index.html' : pathname;
    const abs = path.join(UI_DIR, path.normalize(filePath).replace(/^([/\\])+/, ''));
    if (!abs.startsWith(UI_DIR)) return send(res, 403, 'Forbidden', 'text/plain');
    fs.readFile(abs, (err, buf) => {
      if (err) return send(res, 404, 'Not Found', 'text/plain; charset=utf-8');
      if (path.extname(abs).toLowerCase() === '.html' && TOKEN) {
        // 不再把 token 明文注入页面；改用 HttpOnly Cookie，JS 读不到，
        // 但同源 fetch 会自动携带。SameSite=Lax 阻止跨站请求带上它。
        res.setHeader('Set-Cookie', 'fq_token=' + encodeURIComponent(TOKEN) +
          '; Path=/; HttpOnly; SameSite=Lax');
        return send(res, 200, buf, 'text/html; charset=utf-8');
      }
      send(res, 200, buf, MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream');
    });
  } catch (e) {
    sendJson(res, { ok: false, error: e.message || String(e) }, 500);
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('READY ' + PORT);
});
