'use strict';

/* ================== 状态 ================== */

const DEFAULTS = {
  shelf: [],
  progress: {},
  settings: { theme: 'dark', fontSize: 20, lineHeight: 1.95, fontFamily: 'serif', ttsRate: 1 },
};

const state = {
  view: 'home',
  book: null,
  chapters: [],
  chapter: null,
  chapterIndex: -1,
  store: JSON.parse(JSON.stringify(DEFAULTS)),
  search: { kw: '', list: [], offset: 0, hasMore: false, loading: false },
  tts: { playing: false, idx: 0 },
  session: { loggedIn: false, name: '', avatar: '' },
  shelfMode: 'local',
  official: { books: [], loading: false, loaded: false, error: '' },
  comments: { open: false, itemId: '', offset: 0, list: [], hasMore: false, loading: false },
  cache: new Map(),
  saveTimer: null,
  settingsOpen: false,
};

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

/* ================== 工具 ================== */

async function api(path, options) {
  // 安卓端：由 WebView 内的 API 适配层接管，无需本地 Node 服务与 HTTP 令牌
  if (window.FQAndroidApi) return window.FQAndroidApi.dispatch(path, options || {});
  const opts = Object.assign({}, options || {});
  // token 由服务端以 HttpOnly Cookie 下发，JS 不再持有明文 token；
  // 同源 fetch 默认携带该 Cookie，这里显式声明以确保行为稳定。
  opts.credentials = 'same-origin';
  const res = await fetch(path, opts);
  let json;
  try {
    json = await res.json();
  } catch (e) {
    throw new Error('服务返回异常');
  }
  if (!json.ok) throw new Error((json.error || '请求失败') + (json.hint ? '（' + json.hint + '）' : ''));
  return json;
}

function toast(msg, ms = 2000) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add('hidden'), ms);
}

const esc = (s) =>
  String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const settings = () => Object.assign({}, DEFAULTS.settings, state.store.settings || {});

function cover(url, cls) {
  if (!url) return `<div class="${cls} cover-ph">番</div>`;
  return `<img class="${cls}" src="${esc(url)}" loading="lazy" alt="" onerror="this.outerHTML='<div class=\\'${cls} cover-ph\\'>番</div>'" />`;
}

function fmtWords(n) {
  n = Number(n) || 0;
  return n >= 10000 ? (n / 10000).toFixed(1) + ' 万字' : n ? n + ' 字' : '';
}

/* ================== 持久化 ================== */

function persist() {
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => {
    api('/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state.store),
    }).catch(() => {});
  }, 350);
}

const inShelf = (id) => (state.store.shelf || []).some((b) => String(b.bookId) === String(id));

function addShelf(book, silent) {
  if (!book || inShelf(book.bookId)) return;
  state.store.shelf.unshift({
    bookId: String(book.bookId),
    title: book.title,
    author: book.author,
    cover: book.cover,
    abstract: book.abstract,
    addedAt: Date.now(),
  });
  persist();
  renderShelf();
  refreshStats();
  if (!silent) toast('已加入书架');
}

function toggleShelf() {
  if (!state.book) return;
  if (inShelf(state.book.bookId)) {
    state.store.shelf = state.store.shelf.filter((b) => String(b.bookId) !== String(state.book.bookId));
    persist();
    renderShelf();
    refreshStats();
    $('#btn-add-shelf').textContent = '加入书架';
    toast('已移出书架');
  } else {
    addShelf(state.book);
    $('#btn-add-shelf').textContent = '已在书架';
  }
}

/* ================== 视图 ================== */

function initTitleBar() {
  const bar = document.getElementById('titlebar');
  if (!bar) return;
  const br = bridge();
  bar.addEventListener('mousedown', function (e) {
    if (e.target.closest('.tb-btn')) return;
    if (e.button !== 0) return;
    if (br) br.postMessage('drag');
  });
  bar.addEventListener('dblclick', function (e) {
    if (e.target.closest('.tb-btn')) return;
    if (br) br.postMessage('win|max');
  });
  $$('.tb-btn').forEach(function (b) {
    b.addEventListener('click', function () {
      if (!br) return;
      br.postMessage('win|' + b.dataset.win);
    });
  });
}

function syncChrome() {
  try {
    const b = bridge();
    if (!b) return;
    const bg = getComputedStyle(document.body).backgroundColor || 'rgb(20,23,27)';
    const m = bg.match(/\d+/g);
    if (!m || m.length < 3) return;
    const hex = '#' + m.slice(0, 3).map((x) => ('0' + Number(x).toString(16)).slice(-2)).join('');
    b.postMessage('chrome|' + hex);
  } catch (e) { /* ignore */ }
}

function show(view) {
  state.view = view;
  $$('.view').forEach((el) => el.classList.add('hidden'));
  const map = {
    home: '#view-home',
    discover: '#view-discover',
    search: '#view-search',
    settings: '#view-settings',
    comic: '#view-comic',
    book: '#view-book',
  };
  if (map[view]) {
    const el = $(map[view]);
    el.classList.remove('hidden');
    el.classList.remove('anim-in');
    void el.offsetWidth;
    el.classList.add('anim-in');
  }
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.nav === view));
  document.querySelector('.main').scrollTop = 0;
}

/* ================== 书架 ================== */

function progressOf(bookId) {
  return (state.store.progress || {})[String(bookId)] || null;
}

function renderShelf() {
  const shelf = state.store.shelf || [];
  const grid = $('#shelf-grid');
  const officialMode = state.shelfMode === 'official';
  grid.innerHTML = shelf
    .map((b) => {
      const p = progressOf(b.bookId);
      return `<div class="book-card" data-book="${esc(b.bookId)}">
        ${cover(b.cover, 'book-cover')}
        <div class="t">${esc(b.title)}</div>
        <div class="a">${p && p.itemId ? '读到 ' + esc(p.title || '') : esc(b.author || '')}</div>
      </div>`;
    })
    .join('');
  grid.classList.toggle('hidden', officialMode);
  const empty = $('#shelf-empty');
  if (empty) empty.classList.toggle('hidden', officialMode || shelf.length > 0);
  const officialWrap = $('#official-shelf-wrap');
  if (officialWrap) officialWrap.classList.toggle('hidden', !officialMode);
  $$('#shelf-mode button').forEach((el) => el.classList.toggle('active', el.dataset.mode === (officialMode ? 'official' : 'local')));
  const refreshBtn = $('#btn-refresh-official');
  if (refreshBtn) refreshBtn.classList.toggle('hidden', !officialMode);
  renderContinue();
  renderOfficialShelf();
  refreshStats();
}

function renderOfficialShelf() {
  const grid = $('#official-shelf-grid');
  if (!grid) return;
  const empty = $('#official-empty');
  const status = $('#official-status');
  const action = $('#btn-official-action');
  const o = state.official;

  if (!state.session.loggedIn) {
    grid.innerHTML = '';
    empty.classList.remove('hidden');
    $('#official-empty-title').textContent = '登录后查看官方书架';
    $('#official-empty-desc').textContent = '登录番茄账号后，官方书架里的书会显示在这里';
    action.textContent = '登录';
    action.dataset.action = 'login';
    action.classList.remove('hidden');
    status.textContent = '';
    return;
  }

  if (o.loading && !o.books.length) {
    grid.innerHTML = '';
    empty.classList.remove('hidden');
    $('#official-empty-title').textContent = '正在读取官方书架…';
    $('#official-empty-desc').textContent = '正在同步账号书架';
    action.classList.add('hidden');
    status.textContent = '';
    return;
  }

  if (o.error) {
    grid.innerHTML = '';
    empty.classList.remove('hidden');
    $('#official-empty-title').textContent = '官方书架加载失败';
    $('#official-empty-desc').textContent = o.error;
    action.textContent = '重试';
    action.dataset.action = 'retry';
    action.classList.remove('hidden');
    status.textContent = '';
    return;
  }

  if (!o.books.length) {
    grid.innerHTML = '';
    empty.classList.remove('hidden');
    $('#official-empty-title').textContent = '官方书架是空的';
    $('#official-empty-desc').textContent = '在书籍详情里点「加入官方书架」，这里会出现同步结果';
    action.classList.add('hidden');
    status.textContent = '';
    return;
  }

  empty.classList.add('hidden');
  action.classList.add('hidden');
  status.textContent = `已同步 ${o.books.length} 本 · 右键书籍可查看操作`;
  grid.innerHTML = o.books
    .map((b) => {
      const p = progressOf(b.bookId);
      return `<div class="book-card official" data-book="${esc(b.bookId)}" data-official="1">
        ${cover(b.cover, 'book-cover')}
        <button class="official-remove" data-remove="${esc(b.bookId)}" title="移出官方书架">×</button>
        <div class="t">${esc(b.title)}</div>
        <div class="a">${esc(b.author || '')}${p && p.itemId ? ' · 读到 ' + esc(p.title || '') : ''}</div>
      </div>`;
    })
    .join('');
}

async function loadOfficialShelf(force) {
  if (!state.session.loggedIn) {
    state.official = { books: [], loading: false, loaded: false, error: '' };
    renderOfficialShelf();
    return;
  }
  if (state.official.loading) return;
  if (state.official.loaded && !force) { renderOfficialShelf(); return; }
  state.official.loading = true;
  state.official.error = '';
  renderOfficialShelf();
  try {
    const data = await api('/api/official-shelf');
    state.official.books = data.books || [];
    state.official.loaded = true;
  } catch (e) {
    state.official.books = [];
    state.official.loaded = false;
    state.official.error = e.message;
    if (/登录|过期/.test(e.message)) {
      state.session = { loggedIn: false, name: '', avatar: '' };
      renderSession();
    }
  } finally {
    state.official.loading = false;
    renderOfficialShelf();
  }
}

function setShelfMode(mode) {
  state.shelfMode = mode === 'official' ? 'official' : 'local';
  renderShelf();
  if (state.shelfMode === 'official') loadOfficialShelf(false);
}

async function toggleOfficialShelf(book) {
  if (!book) return;
  if (book.local) return toast('本地书不能加入官方书架');
  if (!state.session.loggedIn) {
    toast('请先登录番茄账号');
    onLoginClick();
    return;
  }
  const inOfficial = (state.official.books || []).some((b) => String(b.bookId) === String(book.bookId));
  const action = inOfficial ? 'remove' : 'add';
  try {
    await api('/api/official-shelf/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ book: {
        bookId: book.bookId,
        title: book.title,
        author: book.author || '',
        cover: book.cover || '',
        abstract: book.abstract || '',
        category: book.category || '',
      } }),
    });
    toast(inOfficial ? '已移出官方书架' : '已加入官方书架');
    state.official.loaded = false;
    if (state.shelfMode === 'official') await loadOfficialShelf(true);
    else if (state.session.loggedIn) loadOfficialShelf(false);
  } catch (e) {
    toast('官方书架操作失败：' + e.message);
  }
}

async function removeOfficialShelf(bookId) {
  if (!state.session.loggedIn) return toast('请先登录番茄账号');
  if (!confirm('从官方书架移出这本书？')) return;
  try {
    await api('/api/official-shelf/remove', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ book: { bookId: String(bookId) } }),
    });
    state.official.books = (state.official.books || []).filter((b) => String(b.bookId) !== String(bookId));
    renderOfficialShelf();
    toast('已移出官方书架');
  } catch (e) {
    toast('移出失败：' + e.message);
  }
}

function renderContinue() {
  const box = $('#continue-card');
  const shelf = state.store.shelf || [];
  let target = null;
  for (const b of shelf) {
    const p = progressOf(b.bookId);
    if (p && p.itemId) {
      if (!target || (p.at || 0) > (target.p.at || 0)) target = { b, p };
    }
  }
  if (!target || state.shelfMode === 'official') {
    box.classList.add('hidden');
    return;
  }
  const { b, p } = target;
  box.classList.remove('hidden');
  box.dataset.book = b.bookId;
  box.innerHTML = `
    <div class="continue-bg" style="background-image:url('${esc(b.cover || '')}')"></div>
    ${cover(b.cover, 'continue-cover')}
    <div class="continue-info">
      <div class="kicker">继续阅读</div>
      <h2>${esc(b.title)}</h2>
      <p>${esc(p.title || '上次读到')} · ${p.at ? new Date(p.at).toLocaleString('zh-CN', { hour12: false }) : ''}</p>
    </div>
    <button class="btn primary continue-go">继续</button>`;
}

function refreshStats() {
  $('#stat-books').textContent = (state.store.shelf || []).length;
  const seen = new Set();
  for (const p of Object.values(state.store.progress || {})) {
    if (p && p.chapters) seen.add(p.bookId + ':' + p.chapters);
  }
  $('#stat-chapters').textContent = Object.values(state.store.progress || {}).reduce(
    (n, p) => n + (p.count || 0),
    0
  );
}

/* ================== 发现 ================== */

async function loadRank() {
  const box = $('#rank-list');
  box.innerHTML = '<div class="sub">加载中…</div>';
  try {
    const data = await api('/api/rank');
    const list = data.list || [];
    box.innerHTML = list
      .map(
        (b, i) => `<div class="rank-row" data-book="${esc(b.bookId)}">
          <div class="rank-no">${i + 1}</div>
          ${cover(b.cover, 'rank-cover')}
          <div class="rank-info">
            <b>${esc(b.title)}</b>
            <p>${esc(b.author)}${b.category ? ' · ' + esc(b.category) : ''}${b.words ? ' · ' + fmtWords(b.words) : ''}</p>
          </div>
          ${b.score ? `<div class="rank-score">${esc(b.score)}</div>` : ''}
        </div>`
      )
      .join('');
  } catch (e) {
    box.innerHTML = `<div class="sub">榜单加载失败：${esc(e.message)}</div>`;
  }
}

/* ================== 搜索 ================== */

async function doSearch(kw, more) {
  kw = String(kw || '').trim();
  if (!kw) return;
  if (!more) {
    state.search = { kw, list: [], offset: 0, hasMore: false, loading: false };
    $('#result-list').innerHTML = '';
    $('#search-meta').textContent = '搜索中…';
    $('#load-more').classList.add('hidden');
  }
  if (state.search.loading) return;
  state.search.loading = true;

  // 直接粘贴链接 / ID
  if (!more && (/fanqienovel\.com/.test(kw) || /^\d{15,25}$/.test(kw))) {
    const m = kw.match(/(\d{15,25})/);
    if (m) {
      state.search.loading = false;
      $('#search-meta').textContent = '';
      await openBook(m[1]);
      return;
    }
  }

  try {
    const data = await api(
      '/api/search?kw=' + encodeURIComponent(kw) + '&offset=' + (more ? state.search.offset : 0)
    );
    state.search.list = more ? state.search.list.concat(data.list) : data.list;
    state.search.offset = data.nextOffset || state.search.list.length;
    state.search.hasMore = !!data.hasMore;
    renderResults();
    $('#search-meta').textContent = state.search.list.length
      ? `找到 ${state.search.list.length} 本${state.search.hasMore ? '（还有更多）' : ''}`
      : '没有找到，换个关键词，或粘贴番茄链接 / 书籍 ID';
    $('#load-more').classList.toggle('hidden', !state.search.hasMore);
  } catch (e) {
    $('#search-meta').textContent = '搜索失败：' + e.message;
  } finally {
    state.search.loading = false;
  }
}

function renderResults() {
  $('#result-list').innerHTML = state.search.list
    .map(
      (b) => `<div class="result-row" data-book="${esc(b.bookId)}">
        ${cover(b.cover, 'result-cover')}
        <div class="result-info">
          <b>${esc(b.title)}</b>
          <div class="meta">
            <span>${esc(b.author)}</span>
            ${b.category ? `<span>${esc(b.category)}</span>` : ''}
            ${b.status ? `<span>${esc(b.status)}</span>` : ''}
            ${b.score ? `<span>★ ${esc(b.score)}</span>` : ''}
          </div>
          ${b.abstract ? `<div class="abs">${esc(b.abstract)}</div>` : ''}
        </div>
      </div>`
    )
    .join('');
}

/* ================== 书籍详情 ================== */

async function openBook(bookId) {
  show('book');
  $('#view-book').dataset.book = String(bookId || '');
  $('#book-title').textContent = '加载中…';
  $('#book-author').textContent = '';
  $('#book-tags').innerHTML = '';
  $('#book-abstract').textContent = '';
  $('#book-hero-bg').style.backgroundImage = '';
  $('#book-cover').removeAttribute('src');
  $('#chapter-list').innerHTML = '';
  $('#chapter-count').textContent = '';
  state.book = null;
  state.chapters = [];

  try {
    const [bookRes, tocRes] = await Promise.all([
      api('/api/book?id=' + encodeURIComponent(bookId)),
      api('/api/toc?id=' + encodeURIComponent(bookId)).catch(() => ({ chapters: [] })),
    ]);
    const b = bookRes.book;
    state.book = b;
    state.chapters = tocRes.chapters || [];
    renderBook(b);
  } catch (e) {
    toast('书籍加载失败：' + e.message);
  }
}

function renderBook(b) {
  $('#book-title').textContent = b.title;
  $('#book-author').textContent = b.author || '佚名';
  $('#book-abstract').textContent = b.abstract || '暂无简介';
  if (b.cover) {
    $('#book-cover').src = b.cover;
    $('#book-hero-bg').style.backgroundImage = `url('${b.cover}')`;
  }
  const chips = [];
  if (b.status) chips.push(b.status);
  if (b.words) chips.push(fmtWords(b.words));
  if (b.category) chips.push(b.category);
  if (b.lastChapter) chips.push('最新：' + b.lastChapter);
  $('#book-tags').innerHTML = chips.map((c) => `<span class="chip">${esc(c)}</span>`).join('');
  $('#btn-add-shelf').textContent = inShelf(b.bookId) ? '已在书架' : '加入书架';
  $('#chapter-count').textContent = state.chapters.length ? `共 ${state.chapters.length} 章` : '';
  $('#chapter-list').innerHTML = state.chapters
    .slice(0, 12)
    .map((c, i) => `<div class="cp-item" data-item="${esc(c.itemId)}">${esc(c.title || '第 ' + (i + 1) + ' 章')}</div>`)
    .join('');
  $('#btn-all-chapters').classList.toggle('hidden', !state.chapters.length);
}

/* ================== 阅读器 ================== */

async function openReader(bookId, itemId) {
  $('#view-reader').classList.remove('hidden');
  $('#reader-article').innerHTML = '<p class="lead">正在加载正文…</p>';
  try {
    if (!state.book || String(state.book.bookId) !== String(bookId)) {
      const b = await api('/api/book?id=' + encodeURIComponent(bookId));
      state.book = b.book;
      state.chapters = (await api('/api/toc?id=' + encodeURIComponent(bookId))).chapters || [];
    }
    if (!state.chapters.length) {
      state.chapters = (await api('/api/toc?id=' + encodeURIComponent(bookId))).chapters || [];
    }
    await gotoChapter(itemId);
  } catch (e) {
    $('#reader-article').innerHTML = `<p class="lead">加载失败：${esc(e.message)}</p>`;
  }
}

function cacheKey(itemId) {
  return String(itemId);
}

async function fetchChapter(itemId) {
  const key = cacheKey(itemId);
  if (state.cache.has(key)) return state.cache.get(key);
  const bookId = state.book ? state.book.bookId : '';
  const data = await api(
    '/api/chapter?item=' + encodeURIComponent(itemId) + '&book=' + encodeURIComponent(bookId)
  );
  state.cache.set(key, data.chapter);
  if (state.cache.size > 8) state.cache.delete(state.cache.keys().next().value);
  return data.chapter;
}

async function gotoChapter(itemId) {
  if (!itemId) return;
  stopTts();
  $('#reader-article').innerHTML = '<p class="lead">正在加载正文…</p>';
  try {
    const ch = await fetchChapter(itemId);
    state.chapter = ch;
    state.chapterIndex = state.chapters.findIndex((c) => String(c.itemId) === String(ch.itemId));
    renderChapter(ch);
  } catch (e) {
    $('#reader-article').innerHTML = `<p class="lead">这一章加载失败：${esc(e.message)}<br /><br />可以试试上一章 / 下一章，或稍后重试。</p>`;
  }
}

function renderChapter(ch) {
  $('#reader-chapter').textContent = ch.title || '未命名章节';
  $('#reader-book').textContent = ch.bookName || (state.book && state.book.title) || '';
  const body = $('#reader-body');
  const article = $('#reader-article');

  if (ch.locked) {
    article.innerHTML = '<p class="lead">这一章需要付费或登录后才能阅读。</p>';
  } else if (ch.paragraphs && ch.paragraphs.length) {
    article.innerHTML = ch.paragraphs.map((p) => `<p>${esc(p)}</p>`).join('');
  } else {
    article.innerHTML = '<p class="lead">本章暂无内容。</p>';
  }
  $('#btn-next-at-end').textContent = ch.nextItemId ? '下一章' : '已经是最后一章';
  // 引擎返回的章节没有 prev/next，用目录推算
  const idx = state.chapterIndex;
  if (!ch.nextItemId && idx >= 0 && idx < state.chapters.length - 1) {
    ch.nextItemId = state.chapters[idx + 1].itemId;
  }
  if (!ch.prevItemId && idx > 0) {
    ch.prevItemId = state.chapters[idx - 1].itemId;
  }
  $('#btn-next-at-end').textContent = ch.nextItemId ? '下一章' : '已经是最后一章';
  $('#btn-prev').disabled = !ch.prevItemId;
  $('#btn-next').disabled = !ch.nextItemId;
  body.scrollTop = 0;
  updatePill();
  markTocActive();
  saveProgress();
}

function updatePill() {
  const idx = state.chapterIndex;
  const total = state.chapters.length;
  $('#pill-num').textContent = idx >= 0 && total ? `${idx + 1} / ${total}` : '';
  $('#pill-bar').style.width = idx >= 0 && total ? ((idx + 1) / total) * 100 + '%' : '0';
}

function markTocActive() {
  const cur = state.chapter && state.chapter.itemId;
  $$('#toc-list .toc-item').forEach((el) => el.classList.toggle('active', el.dataset.item === cur));
}

function saveProgress() {
  if (!state.chapter || !state.book) return;
  const id = String(state.book.bookId);
  state.store.progress = state.store.progress || {};
  const prev = state.store.progress[id] || {};
  state.store.progress[id] = {
    itemId: state.chapter.itemId,
    title: state.chapter.title,
    scroll: $('#reader-body').scrollTop,
    at: Date.now(),
    count: state.chapterIndex >= 0 ? state.chapterIndex + 1 : prev.count || 0,
  };
  persist();
  refreshStats();
}

function closeReader() {
  stopTts();
  saveProgress();
  $('#view-reader').classList.add('hidden');
  if (state.book) show('book');
  else show('home');
  renderShelf();
}

async function nextChapter() {
  if (!state.chapter || !state.chapter.nextItemId) return toast('已经是最后一章');
  await gotoChapter(state.chapter.nextItemId);
}
async function prevChapter() {
  if (!state.chapter || !state.chapter.prevItemId) return toast('已经是第一章');
  await gotoChapter(state.chapter.prevItemId);
}

/* ================== 目录 / 设置抽屉 ================== */

function renderToc(filter) {
  const kw = String(filter || '').trim();
  const cur = state.chapter && state.chapter.itemId;
  $('#toc-list').innerHTML = state.chapters
    .filter((c) => !kw || (c.title || '').includes(kw))
    .map(
      (c, i) =>
        `<div class="toc-item ${c.itemId === cur ? 'active' : ''}" data-item="${esc(c.itemId)}">${esc(
          c.title || '第 ' + (i + 1) + ' 章'
        )}</div>`
    )
    .join('');
  const active = $('#toc-list .toc-item.active');
  if (active) active.scrollIntoView({ block: 'center' });
}

function openToc() {
  if (!state.chapters.length) return toast('目录为空');
  renderToc('');
  $('#toc-drawer').classList.remove('hidden');
}

/* ================== 朗读 ================== */

const ttsBridge = () => bridge();

function stopTts() {
  _speakSeq++;
  try { if (_audio) { _audio.pause(); _audio.removeAttribute('src'); } } catch (e) { }
  state.tts.playing = false;
  const br = ttsBridge();
  if (br) {
    try {
      br.postMessage('stop');
    } catch (e) {}
  }
  if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
  $$('.reader-article p.tts-on').forEach((p) => p.classList.remove('tts-on'));
  $('#btn-tts').textContent = '♪';
}

let _audio = null;
function audioEl() {
  if (!_audio) _audio = new Audio();
  window.__audio = _audio;
  return _audio;
}

function playBlob(url) {
  const a = audioEl();
  try { a.pause(); a.currentTime = 0; } catch (e) { }
  a.src = url;
  return new Promise(function (resolve, reject) {
    function cleanup() {
      a.removeEventListener('ended', onEnd);
      a.removeEventListener('error', onErr);
    }
    function onEnd() { cleanup(); resolve(); }
    function onErr() { cleanup(); reject(new Error('audio error')); }
    a.addEventListener('ended', onEnd);
    a.addEventListener('error', onErr);
    const p = a.play();
    if (p && p.catch) p.catch(function (e) { cleanup(); reject(e); });
  });
}

async function speakOnline(text, rate) {
  const res = await fetch('/api/tts?rate=' + encodeURIComponent(rate) + '&text=' + encodeURIComponent(text), {
    credentials: 'same-origin',
  });
  if (!res.ok) throw new Error('TTS ' + res.status);
  const blob = await res.blob();
  if (!blob.size) throw new Error('空音频');
  const url = URL.createObjectURL(blob);
  try {
    await playBlob(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

let _speakSeq = 0;

function speakCurrent() {
  if (!state.tts.playing) return;
  const paras = $$('#reader-article p');
  const i = state.tts.idx;
  if (i >= paras.length) {
    // 本章读完：有下一章就自动接上
    const next = state.chapter && state.chapter.nextItemId;
    if (!next) {
      stopTts();
      return toast('全书读完了');
    }
    toast('本章读完，继续下一章');
    const keepSpeed = Number(settings().ttsRate) || 1;
    state.tts.playing = false;
    gotoChapter(next).then(function () {
      if (!document.getElementById('view-reader') || document.getElementById('view-reader').classList.contains('hidden')) return;
      state.tts.playing = true;
      state.tts.idx = 0;
      state.tts.rate = keepSpeed;
      $('#btn-tts').textContent = '■';
      speakCurrent();
    }).catch(function () {
      stopTts();
      toast('下一章加载失败');
    });
    return;
  }
  const p = paras[i];
  $$('.reader-article p.tts-on').forEach(function (el) { el.classList.remove('tts-on'); });
  p.classList.add('tts-on');
  p.scrollIntoView({ block: 'center', behavior: 'smooth' });
  const text = (p.textContent || '').trim();
  if (!text) { state.tts.idx++; return speakCurrent(); }

  const rate = Number(settings().ttsRate) || 1;
  const seq = ++_speakSeq;
  if (window.FQNative) {
    // 安卓端直接调用系统 TextToSpeech，避免 WebView 自动播放限制与在线 TTS 依赖
    state.tts.startedAt = Date.now();
    state.tts.lastText = text;
    window.FQNative.postMessage('speak|' + rate + '|' + text);
    return;
  }
  speakOnline(text, rate).then(function () {
    if (!state.tts.playing || seq !== _speakSeq) return;
    state.tts.idx++;
    speakCurrent();
  }).catch(function (e) {
    if (!state.tts.playing || seq !== _speakSeq) return;
    const br = ttsBridge();
    if (br) {
      state.tts.startedAt = Date.now();
      state.tts.lastText = text;
      br.postMessage('speak|' + rate + '|' + text);
      return;
    }
    stopTts();
    toast('朗读失败：' + (e.message || '无法获取在线语音'));
  });
}

window.__onTtsError = function (reason) {
  stopTts();
  if (reason === 'no-voice') {
    toast('未找到可用语音：系统没装中文语音包，本版也还没内置语音');
  } else {
    toast('朗读失败');
  }
};

window.__onTtsDone = function () {
  // 上一段刚开始就"读完"，说明其实没有出声（没装语音/引擎失败）
  // 安卓端由原生 TextToSpeech 通过 __onTtsError('no-voice') 报告无语音，不做此启发式判断
  if (!window.FQNative && state.tts.playing && state.tts.startedAt && (Date.now() - state.tts.startedAt) < 400 && (state.tts.lastText || '').length > 4) {
    stopTts();
    toast('朗读失败：没有可用的语音引擎');
    return;
  }
  if (!state.tts.playing) return;
  state.tts.idx++;
  speakCurrent();
};

function toggleTts() {
  if (!ttsBridge() && typeof speechSynthesis === 'undefined') return toast('当前环境不支持朗读');
  if (state.tts.playing) return stopTts();
  const top = $('#reader-body').scrollTop;
  const paras = $$('#reader-article p');
  let start = paras.findIndex((p) => p.offsetTop - 80 >= top);
  if (start < 0) start = 0;
  state.tts.playing = true;
  state.tts.idx = start;
  $('#btn-tts').textContent = '■';
  speakCurrent();
}

/* ================== 设置 ================== */

function applySettings() {
  const s = settings();
  document.body.className = 'theme-' + s.theme;
  setTimeout(syncChrome, 30);
  const article = $('#reader-article');
  if (article) {
    article.style.setProperty('--r-size', s.fontSize + 'px');
    article.style.setProperty('--r-line', s.lineHeight);
    article.style.setProperty(
      '--r-font',
      s.fontFamily === 'sans'
        ? '"Microsoft YaHei", "PingFang SC", sans-serif'
        : '"Songti SC", "SimSun", "Source Han Serif SC", serif'
    );
  }
  $$('.theme-card').forEach((el) => el.classList.toggle('active', el.dataset.theme === s.theme));
  $$('#font-family button, #r-font-family button').forEach((el) =>
    el.classList.toggle('active', el.dataset.family === s.fontFamily)
  );
  $('#font-value').textContent = s.fontSize;
  $('#r-font-value').textContent = s.fontSize;
  $('#line-height').value = s.lineHeight;
  $('#r-line-height').value = s.lineHeight;
  $('#line-value').textContent = Number(s.lineHeight).toFixed(1);
  $('#r-line-value').textContent = Number(s.lineHeight).toFixed(1);
  $('#tts-rate').value = s.ttsRate;
  $('#tts-rate-value').textContent = Number(s.ttsRate).toFixed(1) + '×';
}

function changeSetting(key, value) {
  state.store.settings = Object.assign({}, settings(), { [key]: value });
  applySettings();
  persist();
}

/* ================== 登录 & 评论 ================== */

function bridge() {
  if (window.FQNative) {
    return { postMessage: function (msg) { window.FQNative.postMessage(String(msg)); } };
  }
  return window.chrome && window.chrome.webview ? window.chrome.webview : null;
}

async function loadSession() {
  try {
    const data = await api('/api/session');
    state.session = { loggedIn: !!data.loggedIn, name: data.name || '', avatar: data.avatar || '' };
  } catch (e) {
    state.session = { loggedIn: false, name: '', avatar: '' };
  }
  renderSession();
  if (state.session.loggedIn) loadOfficialShelf(false);
  else {
    state.official = { books: [], loading: false, loaded: false, error: '' };
    renderOfficialShelf();
  }
}

function renderSession() {
  const s = state.session;
  const nameEl = $('#user-name');
  const avatarEl = $('#user-avatar');
  const btn = $('#btn-login');
  if (!nameEl) return;
  if (s.loggedIn) {
    nameEl.textContent = s.name || '已登录';
    if (s.avatar) {
      avatarEl.textContent = '';
      avatarEl.style.backgroundImage = `url('${s.avatar}')`;
    } else {
      avatarEl.style.backgroundImage = '';
      avatarEl.textContent = (s.name || '番').slice(0, 1);
    }
    btn.textContent = '退出';
  } else {
    nameEl.textContent = '未登录';
    avatarEl.style.backgroundImage = '';
    avatarEl.textContent = '番';
    btn.textContent = '登录';
  }
  updateComposeHint();
}

function onLoginClick() {
  if (state.session.loggedIn) {
    api('/api/logout', { method: 'POST' }).then(() => {
      state.session = { loggedIn: false, name: '', avatar: '' };
      state.official = { books: [], loading: false, loaded: false, error: '' };
      renderSession();
      renderShelf();
      toast('已退出登录');
    });
    return;
  }
  const b = bridge();
  if (!b) {
    toast('登录需要在桌面客户端里进行');
    return;
  }
  b.postMessage('login');
  toast('请在弹出的窗口里登录番茄账号');
}

window.__onLogin = async function () {
  await loadSession();
  if (state.session.loggedIn) {
    toast('登录成功：' + (state.session.name || '已登录'));
    if (state.comments.open) loadComments(true);
    if (state.shelfMode === 'official') loadOfficialShelf(true);
  } else {
    toast('登录未完成，请重新登录后再试');
  }
};

async function openComments(itemId) {
  if (!state.book) return toast('先打开一本书');
  state.comments = { open: true, itemId: itemId || '', offset: 0, list: [], hasMore: false, loading: false };
  $('#comments-title').textContent = itemId ? '本章评论' : '书籍评论';
  $('#comment-list').innerHTML = '<div class="comment-empty">加载中…</div>';
  $('#comment-drawer').classList.remove('hidden');
  updateComposeHint();
  await loadComments(true);
}

function updateComposeHint() {
  const hint = $('#compose-hint');
  if (!hint) return;
  hint.textContent = state.session.loggedIn ? '' : '登录后可以发表评论';
  $('#comment-send').disabled = !state.session.loggedIn;
}

async function loadComments(reset) {
  const c = state.comments;
  if (!c || !c.open || c.loading) return;
  c.loading = true;
  if (reset) {
    c.offset = 0;
    c.list = [];
  }
  try {
    const data = await api(
      '/api/comments?book=' +
        encodeURIComponent(state.book.bookId) +
        '&item=' +
        encodeURIComponent(c.itemId || '') +
        '&offset=' +
        c.offset
    );
    c.list = c.list.concat(data.list || []);
    c.offset = data.nextOffset || c.list.length;
    c.hasMore = !!data.hasMore;
    renderComments();
  } catch (e) {
    $('#comment-list').innerHTML = `<div class="comment-empty">${esc(e.message)}</div>`;
  } finally {
    c.loading = false;
  }
}

function renderComments() {
  const c = state.comments;
  const box = $('#comment-list');
  if (!c.list.length) {
    box.innerHTML = '<div class="comment-empty">还没有评论，来抢沙发</div>';
    return;
  }
  const items = c.list
    .map((it) => {
      const avatar = it.avatar
        ? `<div class="comment-avatar" style="background-image:url('${esc(it.avatar)}')"></div>`
        : `<div class="comment-avatar">${esc((it.user || '书').slice(0, 1))}</div>`;
      const replies = (it.replyList || [])
        .map((r) => `<div class="comment-reply"><b>${esc(r.user)}：</b>${esc(r.text)}</div>`)
        .join('');
      const time = it.time ? new Date(it.time * 1000).toLocaleDateString('zh-CN') : '';
      return `<div class="comment-item">
        ${avatar}
        <div class="comment-body">
          <div class="comment-meta">
            <span>${esc(it.user)}</span>
            ${it.isAuthor ? '<span class="comment-author">作者</span>' : ''}
            <span>${esc(time)}</span>
          </div>
          <div class="comment-text">${esc(it.text)}</div>
          <div class="comment-stats"><span>👍 ${it.likes}</span><span>💬 ${it.replies}</span></div>
          ${replies}
        </div>
      </div>`;
    })
    .join('');
  box.innerHTML = items + (c.hasMore ? '<div class="comment-empty"><button class="btn ghost" id="comments-more">加载更多</button></div>' : '');
}

async function sendComment() {
  if (!state.session.loggedIn) return toast('请先登录');
  const text = $('#comment-text').value.trim();
  if (!text) return toast('说点什么吧');
  const btn = $('#comment-send');
  btn.disabled = true;
  try {
    await api('/api/comment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bookId: state.book.bookId, itemId: state.comments.itemId || '', text }),
    });
    $('#comment-text').value = '';
    toast('评论已发布');
    await loadComments(true);
  } catch (e) {
    toast('发布失败：' + e.message);
  } finally {
    btn.disabled = false;
  }
}


/* ================== 漫画 ================== */

async function openComic(raw) {
  const m = String(raw || '').match(/(\d{8,25})/);
  if (!m) return toast('没识别出漫画 ID');
  const id = m[1];
  const box = document.querySelector('#comic-detail');
  const pages = document.querySelector('#comic-pages');
  pages.innerHTML = '';
  box.innerHTML = '<div class="comic-hint">加载中…</div>';
  state.pendingComic = null;
  try {
    const data = await api('/api/comic?id=' + id);
    const c = data.comic;
    state.comic = c;
    let chapters = [];
    try {
      const toc = await api('/api/toc?id=' + c.bookId);
      chapters = toc.chapters || [];
    } catch (e) { /* 忽略 */ }
    state.comicChapters = chapters;

    const coverUrl = c.cover ? esc(c.cover) : '';
    let html = '<div class="comic-hero">' +
      (coverUrl ? '<img src="' + coverUrl + '" alt="" onerror="this.style.display=\'none\'" />' : '') +
      '<div class="info"><h2>' + esc(c.title) + '</h2>' +
      '<div class="meta">' + esc(c.author) + (chapters.length ? ' · 共 ' + chapters.length + ' 话' : '') + '</div>' +
      '<p>' + esc(c.abstract || '暂无简介') + '</p></div></div>';

    if (chapters.length) {
      html += '<div class="comic-chapters">' + chapters.slice(0, 60).map(function (ch, i) {
        return '<button class="chip-comic" data-item="' + esc(ch.itemId) + '">' + esc(ch.title || ('第 ' + (i + 1) + ' 话')) + '</button>';
      }).join('') + '</div>';
    }
    box.innerHTML = html;

    pages.innerHTML = chapters.length ? '<div class="comic-hint">点上面的章节开始阅读</div>' : '<div class="comic-hint">这部漫画没有可读章节</div>';
  } catch (e) {
    box.innerHTML = '<div class="comic-hint">' + esc(e.message) +
      '。<button class="mini-btn" data-opencomic="' + esc(id) + '">在浏览器打开官方页</button></div>';
  }
}

async function loadComicChapter(bookId, itemId) {
  const pages = document.querySelector('#comic-pages');
  state.pendingComic = itemId;
  pages.innerHTML = '<div class="comic-hint">加载中…</div>';
  try {
    const data = await api('/api/comic/chapter?item=' + encodeURIComponent(itemId) +
      '&book=' + encodeURIComponent(bookId || ''));
    window.__onComic(itemId, data.images || []);
  } catch (e) {
    state.pendingComic = null;
    pages.innerHTML = '<div class="comic-hint">' + esc(e.message) +
      '。<button class="mini-btn" data-opencomic-item="' + esc(itemId) + '">在浏览器打开这一话</button></div>';
  }
}

window.__onComic = function (itemId, urls) {
  if (state.pendingComic !== itemId) return;
  state.pendingComic = null;
  clearTimeout(state.comicTimer);
  const pages = document.querySelector('#comic-pages');
  const list = (urls || []).map(function (u) { return String(u).replace(/^http:/, 'https:'); })
    .filter(function (u) { return /novel-pic/.test(u) && !/tplv-resize/.test(u); });
  if (!list.length) {
    pages.innerHTML = '<div class="comic-hint">这一话没有取到图片（可能需要在客户端登录后看）</div>';
    return;
  }
  pages.innerHTML = list.map(function (u) { return '<img src="' + esc(u) + '" loading="lazy" alt="" />'; }).join('');
};


/* ================== 更多菜单 / 导出 / 导入 ================== */

function closeCtx() {
  const m = $('#ctx-menu');
  if (m) m.classList.add('hidden');
}

function showCtx(x, y, items) {
  const m = $('#ctx-menu');
  m.innerHTML = items.map(function (it, i) {
    return '<button class="ctx-item' + (it.danger ? ' danger' : '') + '" data-i="' + i + '">' + esc(it.label) + '</button>';
  }).join('');
  m.classList.remove('hidden');
  const w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = Math.max(8, Math.min(x, innerWidth - w - 8)) + 'px';
  m.style.top = Math.max(8, Math.min(y, innerHeight - h - 8)) + 'px';
  m.onclick = function (e) {
    const b = e.target.closest('.ctx-item');
    if (!b) return;
    const it = items[Number(b.dataset.i)];
    closeCtx();
    if (it && it.action) it.action();
  };
}

function openMoreMenu(anchor) {
  const book = state.book;
  if (!book) return;
  const r = anchor.getBoundingClientRect();
  const inOfficial = (state.official.books || []).some((b) => String(b.bookId) === String(book.bookId));
  showCtx(r.left, r.bottom + 6, [
    { label: '书评', action: function () { if (book.local) return toast('本地书没有书评'); openComments('book', book.bookId); } },
    { label: '缓存离线', action: function () { startExport(true); } },
    { label: inOfficial ? '移出官方书架' : '加入官方书架', action: function () { toggleOfficialShelf(book).then(() => { $('#btn-add-shelf').textContent = inShelf(book.bookId) ? '已在书架' : '加入书架'; }); } },
    { label: '下载封面', action: downloadCover },
    { label: '编辑简介', action: editAbstract },
    { label: '复制 ID', action: function () { copyText(book.bookId); } },
    { label: '下载 TXT / EPUB', action: function () { openExportModal(); } },
    { label: '清理本书', danger: true, action: removeBook },
  ]);
}

function copyText(t) {
  try {
    navigator.clipboard.writeText(t);
    toast('已复制：' + t);
  } catch (e) {
    toast('复制失败');
  }
}

function downloadCover() {
  const book = state.book;
  if (!book || !book.cover) return toast('这本书没有封面');
  state.pendingCover = book.cover;
  const b = bridge();
  if (!b) return toast('需要在客户端里使用');
  b.postMessage('picksave|' + (book.title || 'cover') + '.jpg');
}

window.__onPickSave = function (p, cap) {
  if (!p) return;
  api('/api/book/save-cover', { method: 'POST', body: JSON.stringify({ url: state.pendingCover, path: p, cap: cap }) })
    .then(function () { toast('封面已保存：' + p); })
    .catch(function (e) { toast(e.message); });
};

function editAbstract() {
  const book = state.book;
  const cur = book.abstract || '';
  const v = prompt('编辑简介（只保存在本机）', cur);
  if (v == null) return;
  state.store.overrides = state.store.overrides || {};
  state.store.overrides[book.bookId] = v;
  persist();
  $('#book-abstract').textContent = v;
  toast('已保存');
}

function removeBook() {
  const book = state.book;
  if (!confirm('从书架移除《' + book.title + '》？离线缓存不会自动删除。')) return;
  state.store.shelf = (state.store.shelf || []).filter(function (b) { return String(b.bookId) !== String(book.bookId); });
  delete (state.store.progress || {})[book.bookId];
  persist();
  renderShelf();
  show('home');
  toast('已清理');
}

window.__onPickOpen = async function (p, cap) {
  if (!p) return;
  try {
    const r = await api('/api/import', { method: 'POST', body: JSON.stringify({ path: p, cap: cap }) });
    const b = r.book;
    b.cover = b.cover || '';
    state.store.shelf = state.store.shelf || [];
    if (!state.store.shelf.some(function (x) { return x.bookId === b.bookId; })) state.store.shelf.unshift(b);
    persist();
    renderShelf();
    toast('已导入《' + b.title + '》，共 ' + b.chapters + ' 章');
  } catch (e) {
    toast(e.message);
  }
};

/* ---- 导出 ---- */

function openExportModal() {
  const book = state.book;
  if (!book) return;
  state.exportFormat = 'txt';
  $('#export-name').value = book.title;
  $('#export-from').value = '';
  $('#export-to').value = '';
  $('#export-comments').checked = false;
  $('#export-dir').value = state.exportDir || '';
  $('#export-progress').classList.add('hidden');
  $$('#export-format button').forEach(function (b) { b.classList.toggle('active', b.dataset.format === 'txt'); });
  $('#mobile-export') || null;
  $('#modal-export').classList.remove('hidden');
  updateExportSummary();
}

function updateExportSummary() {
  const fmt = (state.exportFormat || 'txt').toUpperCase();
  const from = Number($('#export-from').value) || 0;
  const to = Number($('#export-to').value) || 0;
  const range = from || to ? ('第 ' + (from || 1) + ' - ' + (to || '末尾') + ' 章') : '全本';
  $('#export-summary').textContent = fmt + ' · ' + range;
}

async function startExport(silent) {
  const book = state.book;
  if (!book) return;
  if (!silent && $('#modal-export').classList.contains('hidden')) openExportModal();
  const dir = $('#export-dir').value.trim();
  const name = $('#export-name').value.trim() || book.title;
  const payload = {
    bookId: book.bookId,
    format: state.exportFormat || 'txt',
    dir: dir,
    filename: name,
    from: Number($('#export-from').value) || 1,
    to: Number($('#export-to').value) || 0,
    comments: $('#export-comments').checked,
  };
  if (silent) { payload.dir = ''; payload.filename = name + '-offline'; }
  try {
    const r = await api('/api/export', { method: 'POST', body: JSON.stringify(payload) });
    if (silent) { toast('开始缓存离线…'); }
    pollExport(r.id, silent);
  } catch (e) {
    toast(e.message);
  }
}

function pollExport(id, silent) {
  const bar = $('#export-bar');
  const status = $('#export-status');
  const wrap = $('#export-progress');
  if (!silent) wrap.classList.remove('hidden');
  const timer = setInterval(async function () {
    try {
      const r = await api('/api/export/status?id=' + encodeURIComponent(id));
      const j = r.job;
      const pct = j.total ? Math.round(j.done * 100 / j.total) : 0;
      if (bar) bar.style.width = pct + '%';
      if (status) status.textContent = j.state === 'done' ? '完成' : (j.done + ' / ' + (j.total || '?') + ' 章');
      if (j.state === 'done') {
        clearInterval(timer);
        state.store.exports = state.store.exports || [];
        state.store.exports.unshift({ bookId: state.book.bookId, path: j.path, at: Date.now() });
        persist();
        if (!silent) { $('#modal-export').classList.add('hidden'); }
        toast('已导出：' + j.path);
      } else if (j.state === 'error') {
        clearInterval(timer);
        toast('导出失败：' + j.error);
      }
    } catch (e) {
      clearInterval(timer);
      toast(e.message);
    }
  }, 800);
}

window.__onPickDir = function (p) {
  if (!p) return;
  $('#export-dir').value = p;
  state.exportDir = p;
};

/* ================== 事件 ================== */

function bind() {
  // 导航
  $$('.nav-item').forEach((btn) =>
    btn.addEventListener('click', () => {
      const v = btn.dataset.nav;
      show(v);
      if (v === 'discover' && !$('#rank-list').children.length) loadRank();
      if (v === 'search') setTimeout(() => $('#search-input').focus(), 30);
    })
  );

  $('#brand').addEventListener('click', () => show('home'));
  $('#btn-go-search').addEventListener('click', () => {
    show('search');
    $('#search-input').focus();
  });
  $$('#shelf-mode button').forEach((btn) => btn.addEventListener('click', () => setShelfMode(btn.dataset.mode)));
  $('#btn-refresh-official').addEventListener('click', () => loadOfficialShelf(true));
  $('#btn-official-action').addEventListener('click', function () {
    if (this.dataset.action === 'login') onLoginClick();
    else loadOfficialShelf(true);
  });

  // 书架 / 榜单 / 搜索结果 点击
  $('#btn-import-file').addEventListener('click', function () {
    const b = bridge();
    if (!b) return toast('导入需要在客户端里使用');
    b.postMessage('pickopen');
  });
  $('#btn-more').addEventListener('click', function (e) { openMoreMenu(e.currentTarget); });
  $('#btn-search-more').addEventListener('click', function () { doSearch(state.search.kw, true); });
  $('#btn-pick-dir').addEventListener('click', function () {
    const b = bridge();
    if (!b) return toast('需要在客户端里使用');
    b.postMessage('pickdir');
  });
  $('#btn-export-cancel').addEventListener('click', function () { $('#modal-export').classList.add('hidden'); });
  $('#btn-export-start').addEventListener('click', function () { startExport(false); });
  $('#export-format').addEventListener('click', function (e) {
    const b = e.target.closest('button[data-format]');
    if (!b) return;
    state.exportFormat = b.dataset.format;
    $$('#export-format button').forEach(function (x) { x.classList.toggle('active', x === b); });
    updateExportSummary();
  });
  ['#export-from', '#export-to'].forEach(function (s) { $(s).addEventListener('input', updateExportSummary); });
  document.addEventListener('click', function (e) {
    if (!e.target.closest('#ctx-menu') && !e.target.closest('#btn-more')) closeCtx();
  });

  document.body.addEventListener('click', (e) => {
    const officialRemove = e.target.closest('.official-remove');
    if (officialRemove) {
      e.stopPropagation();
      return removeOfficialShelf(officialRemove.dataset.remove);
    }
    const comicCh = e.target.closest('.chip-comic');
    if (comicCh) return loadComicChapter(state.comic && state.comic.bookId, comicCh.dataset.item);
    const openComicBtn = e.target.closest('[data-opencomic], [data-opencomic-item]');
    if (openComicBtn) {
      const bid = openComicBtn.dataset.opencomic || openComicBtn.dataset.opencomicItem;
      const b = bridge();
      if (b) b.postMessage('opencomic|' + bid);
      return;
    }
    const shelfCard = e.target.closest('.book-card');
    if (shelfCard) return openBook(shelfCard.dataset.book);
    const cont = e.target.closest('#continue-card');
    if (cont) {
      const b = (state.store.shelf || []).find((x) => String(x.bookId) === String(cont.dataset.book));
      const p = progressOf(cont.dataset.book);
      if (b) return openReader(b.bookId, (p && p.itemId) || null);
    }
    const row = e.target.closest('.rank-row, .result-row');
    if (row) return openBook(row.dataset.book);
    const cp = e.target.closest('.cp-item');
    if (cp) return openReader(state.book.bookId, cp.dataset.item);
  });

  const officialGrid = $('#official-shelf-grid');
  if (officialGrid) {
    officialGrid.addEventListener('contextmenu', function (e) {
      const card = e.target.closest('.book-card');
      if (!card) return;
      e.preventDefault();
      showCtx(e.clientX, e.clientY, [
        { label: '打开书籍', action: function () { openBook(card.dataset.book); } },
        { label: '移出官方书架', danger: true, action: function () { removeOfficialShelf(card.dataset.book); } },
      ]);
    });
  }

  // 搜索
  $('#search-btn').addEventListener('click', () => doSearch($('#search-input').value));
  $('#search-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doSearch(e.target.value);
  });
  initTitleBar();
  const verEl = $('#app-version');
  if (verEl && window.__APP_VERSION) verEl.textContent = window.__APP_VERSION;
  $('#btn-check-update').addEventListener('click', function () {
    const b = bridge();
    if (!b) return toast('检查更新需要在客户端里使用');
    b.postMessage('checkupdate');
    toast('正在检查更新…');
  });
  // placeholder('click', () => doSearch(state.search.kw, true));
  $('#comic-btn').addEventListener('click', () => openComic($('#comic-input').value));
  $('#comic-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') openComic(e.target.value); });

  // 导入
  $('#btn-import').addEventListener('click', () => {
    $('#import-modal').classList.remove('hidden');
    $('#import-input').value = '';
    $('#import-input').focus();
  });
  $('#import-cancel').addEventListener('click', () => $('#import-modal').classList.add('hidden'));
  $('#import-ok').addEventListener('click', () => {
    const v = $('#import-input').value.trim();
    const m = v.match(/(\d{15,25})/);
    if (!m) return toast('没识别出书籍 ID');
    $('#import-modal').classList.add('hidden');
    openBook(m[1]);
  });
  $('#import-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#import-ok').click();
    if (e.key === 'Escape') $('#import-modal').classList.add('hidden');
  });

  // 详情页
  $('#book-back').addEventListener('click', () => show('home'));
  $('#btn-add-shelf').addEventListener('click', toggleShelf);
  $('#btn-read').addEventListener('click', () => {
    if (!state.book) return;
    addShelf(state.book, true);
    const p = progressOf(state.book.bookId);
    const item = (p && p.itemId) || (state.chapters[0] && state.chapters[0].itemId);
    if (!item) return toast('目录为空');
    openReader(state.book.bookId, item);
  });
  $('#btn-all-chapters').addEventListener('click', () => {
    if (!state.chapters.length) return;
    $('#toc-filter').value = '';
    openToc();
  });

  // 阅读器
  $('#reader-back').addEventListener('click', closeReader);
  $('#btn-prev').addEventListener('click', prevChapter);
  $('#btn-next').addEventListener('click', nextChapter);
  $('#btn-next-at-end').addEventListener('click', nextChapter);
  $('#btn-login').addEventListener('click', onLoginClick);
  $('#btn-comments').addEventListener('click', () => openComments(state.chapter ? state.chapter.itemId : ''));
  $('#btn-book-comments').addEventListener('click', () => openComments(''));
  $('#comments-close').addEventListener('click', () => {
    state.comments.open = false;
    $('#comment-drawer').classList.add('hidden');
  });
  $('#comment-send').addEventListener('click', sendComment);
  document.body.addEventListener('click', (e) => {
    if (e.target.id === 'comments-more') loadComments(false);
  });

  $('#btn-tts').addEventListener('click', toggleTts);
  $('#btn-toc').addEventListener('click', openToc);
  $('#toc-close').addEventListener('click', () => $('#toc-drawer').classList.add('hidden'));
  $('#toc-filter').addEventListener('input', (e) => renderToc(e.target.value));
  $('#toc-list').addEventListener('click', (e) => {
    const item = e.target.closest('.toc-item');
    if (!item) return;
    $('#toc-drawer').classList.add('hidden');
    gotoChapter(item.dataset.item);
  });

  $('#btn-reader-settings').addEventListener('click', () => $('#reader-settings').classList.remove('hidden'));
  $('#rs-close').addEventListener('click', () => $('#reader-settings').classList.add('hidden'));

  // 设置项
  document.body.addEventListener('click', (e) => {
    const themeBtn = e.target.closest('.theme-card');
    if (themeBtn) changeSetting('theme', themeBtn.dataset.theme);
    const famBtn = e.target.closest('#font-family button, #r-font-family button');
    if (famBtn) changeSetting('fontFamily', famBtn.dataset.family);
  });
  const bindStepper = (minus, plus, delta) => {
    if ($(minus)) $(minus).addEventListener('click', () => changeSetting('fontSize', Math.min(30, Math.max(14, settings().fontSize + delta))));
    if ($(plus)) $(plus).addEventListener('click', () => changeSetting('fontSize', Math.min(30, Math.max(14, settings().fontSize + delta))));
  };
  bindStepper('#font-minus', '#font-plus', -1);
  bindStepper('#r-font-minus', '#r-font-plus', 1);
  $('#line-height').addEventListener('input', (e) => changeSetting('lineHeight', Number(e.target.value)));
  $('#r-line-height').addEventListener('input', (e) => changeSetting('lineHeight', Number(e.target.value)));
  $('#tts-rate').addEventListener('input', (e) => changeSetting('ttsRate', Number(e.target.value)));

  // 阅读滚动：工具栏收起 + 保存进度
  let st = null;
  $('#reader-body').addEventListener('scroll', () => {
    const y = $('#reader-body').scrollTop;
    $('#reader-head').classList.toggle('hide', y > 60);
    clearTimeout(st);
    st = setTimeout(saveProgress, 700);
  });

  // 点击正文切换工具栏
  $('#reader-body').addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    $('#reader-head').classList.toggle('hide');
  });

  // 快捷键
  document.addEventListener('keydown', (e) => {
    if ($('#view-reader').classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      if (!$('#toc-drawer').classList.contains('hidden')) return $('#toc-drawer').classList.add('hidden');
      if (!$('#reader-settings').classList.contains('hidden')) return $('#reader-settings').classList.add('hidden');
      return closeReader();
    }
    if (e.key === 'ArrowLeft') prevChapter();
    if (e.key === 'ArrowRight') nextChapter();
    if (e.key === ' ') {
      e.preventDefault();
      const body = $('#reader-body');
      body.scrollBy({ top: body.clientHeight * 0.85, behavior: 'smooth' });
    }
  });
}

/* ================== 启动 ================== */

async function init() {
  bind();
  try {
    const data = await api('/api/state');
    state.store = Object.assign(JSON.parse(JSON.stringify(DEFAULTS)), data.state || {});
  } catch (e) {
    /* 用默认值 */
  }
  applySettings();
  await loadSession();
  renderShelf();
  show('home');

  const params = new URLSearchParams(location.search);
  const q = params.get('q');
  const comicParam = params.get('comic');
  if (comicParam) { show('comic'); setTimeout(() => openComic(comicParam), 300); }
  const bookId = params.get('book');
  if (q) {
    show('search');
    $('#search-input').value = q;
    doSearch(q);
  }
  if (bookId) {
    await openBook(bookId);
    if (params.get('read') === '1') {
      const p = progressOf(bookId);
      const item = params.get('item') || (p && p.itemId) || (state.chapters[0] && state.chapters[0].itemId);
      if (item) await openReader(bookId, item);
    }
    if (params.get('comments') === '1') {
      await openComments(params.get('item') || '');
    }
  }
}

init().catch(function(e){ window.__initErr = 'init: ' + e.message; document.title = 'INITERR ' + e.message; });
