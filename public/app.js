'use strict';
/* FileHub 前端：侧边栏导航 + 文件表格 + 分享/搜索/日志 */
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
// 站点根路径：默认根部署（BASE=''）。挂在反向代理子路径下时，把 index.html
// 的 <html> 标签加 data-base="/子路径"，全站 API 请求、登录跳转与分享链接
// 都会自动带上前缀（旧版硬编码 '/'，子路径部署必 404）
const BASE = (() => {
  const b = document.documentElement.dataset.base || '';
  return b === '/' ? '' : b.replace(/\/+$/, '');
})();
// 防御式绑定：元素缺失时只跳过，不抛异常中断后续初始化
function on(selOrEl, ev, fn) {
  const el = typeof selOrEl === 'string' ? $(selOrEl) : selOrEl;
  if (el) el.addEventListener(ev, fn);
  return el;
}

let state = { rootDir: '', curPath: '', quick: {}, platform: '', searching: false };
let sharesMap = Object.create(null); // relPath -> share（用于表格「分享状态」列）

/* ---------------- 工具 ---------------- */
function fmtSize(b) {
  if (b === null || b === undefined) return '—';
  if (b < 1024) return b + ' B';
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1, n = b;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return (n >= 100 ? n.toFixed(0) : n.toFixed(1)) + ' ' + u[i];
}
function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function fmtLeft(ts) {
  if (!ts) return '永久有效';
  const s = Math.floor((ts - Date.now()) / 1000);
  if (s <= 0) return '已过期';
  if (s < 60) return s + ' 秒后过期';
  if (s < 3600) return Math.floor(s / 60) + ' 分钟后过期';
  if (s < 86400) return Math.floor(s / 3600) + ' 小时后过期';
  return Math.floor(s / 86400) + ' 天后过期';
}
async function api(url, opt) {
  const r = await fetch(url, opt);
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  if (!r.ok && r.status === 401 && data && data.code === 'AUTH') {
    location.href = BASE + '/login';
    return null;
  }
  if (!r.ok && r.status === 409 && data && data.code === 'NO_ROOT') { showSetup(); return null; }
  if (!r.ok) {
    const err = new Error((data && data.error) || ('请求失败 ' + r.status));
    err.status = r.status;
    err.data = data;   // 带上响应体（如分片进度 received），调用方可据此恢复
    throw err;
  }
  return data;
}
let toastTimer;
function toast(msg, tone = 'info') {
  const t = $('#toast');
  if (!t) return;
  t.dataset.tone = tone;
  t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer);
  // 停留时长随文案长度延长：失败清单、批量操作结果这类长句，2.2 秒读不完就消失了
  toastTimer = setTimeout(() => t.classList.add('hidden'), Math.min(7000, 3000 + Math.max(0, String(msg).length - 16) * 60));
}
async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text); return true;
    }
  } catch (e) {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch (e) { return false; }
}
/* ---------------- 主题切换 ---------------- */
function applyThemeUI() {
  const dark = document.documentElement.dataset.theme === 'dark';
  const moon = $('#ic-moon'), sun = $('#ic-sun'), label = $('#theme-label');
  if (moon) moon.classList.toggle('hidden', dark);
  if (sun) sun.classList.toggle('hidden', !dark);
  if (label) label.textContent = dark ? '浅色模式' : '深色模式';
  $('#btn-theme').title = dark ? '切换到浅色模式' : '切换到深色模式';
  const meta = $('meta[name="theme-color"]');
  if (meta) meta.content = cssVar('--surface');
}
on('#btn-theme', 'click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('fh-theme', next); } catch (e) {}
  applyThemeUI();
  if (statsDays) drawStatsChart(); // 图表配色跟随主题
});
applyThemeUI();

const svgFile = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>`;
const svgDir = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`;
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const joinPath = (a, b) => (a ? a.replace(/\/$/, '') + '/' : '') + b;
const fileExt = (name) => {
  const i = name.lastIndexOf('.');
  return i > 0 && i < name.length - 1 ? name.slice(i + 1).toUpperCase() : 'FILE';
};

/* ---------------- 启动 ---------------- */
(async function init() {
  let s;
  try {
    s = await api(BASE + '/api/state');
  } catch (e) {
    // 拉不到状态（网络断开、IP 被封禁的 429、服务端 500）时此前是一个未捕获的
    // rejection：body.preload 一直挂着，整页空白且没有任何提示，
    // 用户分不清是没登录、还是服务挂了
    return showBootError(e);
  }
  if (!s) return;
  state.quick = s.quick || {};
  state.platform = s.platform;
  if (s.disk) renderDisk(s.disk);
  if (!s.initialized) showSetup();
  else { state.rootDir = s.rootDir; showMain(); }
})();

// showBootError 首屏数据拉不到：给出可见的错误原因与重试入口，而不是停在空白页
function showBootError(e) {
  const m = $('#main'), st = $('#setup'), b = $('#boot-error');
  if (m) m.classList.add('hidden');
  if (st) st.classList.add('hidden');
  if (b) {
    const msg = $('#boot-error-msg');
    if (msg) msg.textContent = (e && e.message) || '未知错误';
    b.classList.remove('hidden');
  }
  document.body.classList.remove('preload');
}
on('#boot-retry', 'click', () => location.reload());

function renderDisk(disk) {
  const used = disk.used ?? (disk.total - disk.free);
  const pct = disk.total > 0 ? Math.round(used / disk.total * 100) : 0;
  const p = $('#disk-pill-pct'), b = $('#disk-pill-bar'), pill = $('#disk-pill');
  const f = $('#disk-pill-free');
  if (p) p.textContent = pct + '%';
  if (b) { b.style.width = pct + '%'; b.classList.toggle('warn', pct >= 85); }
  if (f) f.textContent = disk.total > 0 ? `剩余 ${fmtSize(disk.free)}` : '';
  if (pill) {
    pill.title = `磁盘空间：已使用 ${fmtSize(used)} / ${fmtSize(disk.total)}，剩余 ${fmtSize(disk.free)}`;
    pill.classList.toggle('hidden', !(disk.total > 0));
  }
}

function showSetup() {
  const s = $('#setup'); if (s) s.classList.remove('hidden');
  const m = $('#main'); if (m) m.classList.add('hidden');
  // 与 showMain 对称：设置页确定显示后移除 preload（body.preload 会隐藏 #setup）
  requestAnimationFrame(() => document.body.classList.remove('preload'));
}
async function showMain() {
  const s = $('#setup'); if (s) s.classList.add('hidden');
  const m = $('#main'); if (m) m.classList.remove('hidden');
  // 恢复期间先全部隐藏（含顶栏/面包屑），避免闪过默认「所有文件」视图
  $$('.view').forEach(v => v.classList.add('hidden'));
  const tb = $('#topbar'); if (tb) tb.classList.add('hidden');
  await refreshShares();
  // 恢复上次离开时的目录与视图（刷新浏览器不回到默认页）
  let savedView = 'files', savedPath = '';
  try {
    savedView = localStorage.getItem('fh-view') || 'files';
    savedPath = localStorage.getItem('fh-path') || '';
  } catch (e) {}
  if (!$('#view-' + savedView)) savedView = 'files';
  state.curPath = savedPath;
  switchView(savedView);
  // 恢复完成后再恢复进度条动画（本帧渲染完成即移除）
  requestAnimationFrame(() => document.body.classList.remove('preload'));
}

/* ---------------- 设置目录 ---------------- */
on('#setup-confirm', 'click', async () => {
  const v = $('#setup-path').value.trim();
  if (!v) return toast('请输入目录路径');
  try {
    const r = await api(BASE + '/api/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rootDir: v })
    });
    if (!r) return;
    state.rootDir = r.rootDir;
    toast('目录已设置');
    showMain();
  } catch (e) { toast(e.message); }
});
$$('.chip[data-quick]').forEach(c => {
  c.addEventListener('click', () => {
    const v = state.quick[c.dataset.quick];
    if (v) $('#setup-path').value = v; else toast('该目录不可用');
  });
});
on('#setup-browse', 'click', () => {
  const box = $('#setup-browser');
  if (!box) return;
  const show = box.classList.contains('hidden');
  box.classList.toggle('hidden', !show);
  if (show) loadDir('', '#dir-crumb-setup', '#dir-list-setup');
});
on('#setup-dir-ok', 'click', () => {
  if (!dirState.cur) return toast('请先浏览并进入目标目录');
  $('#setup-path').value = dirState.cur;
  const box = $('#setup-browser'); if (box) box.classList.add('hidden');
});

/* ---------------- 视图切换（文件 / 分享管理 / 检查更新） ---------------- */
let curView = 'files';
const mobileNav = window.matchMedia('(max-width: 860px)');
function setMobileNav(open) {
  const toggle = $('#nav-toggle');
  const wasOpen = toggle.getAttribute('aria-expanded') === 'true';
  open = open && mobileNav.matches;
  toggle.setAttribute('aria-expanded', String(open));
  $('#sidebar').classList.toggle('nav-open', open);
  $('#nav-backdrop').classList.toggle('hidden', !open);
  $('.content').inert = open;
  $('.mobile-header').inert = open;
  if (open) $('#nav-close').focus();
  else if (wasOpen && mobileNav.matches) toggle.focus();
}
on('#nav-toggle', 'click', () => setMobileNav(true));
on('#nav-close', 'click', () => setMobileNav(false));
on('#nav-backdrop', 'click', () => setMobileNav(false));
mobileNav.addEventListener('change', () => setMobileNav(false));
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && $('#nav-toggle').getAttribute('aria-expanded') === 'true') setMobileNav(false);
});
// 离开文件视图时的滚动位置与所在目录：切回来时列表会重新加载，加载的瞬间表格是空的、
// 页面高度塌缩，浏览器会把滚动条钳回顶部——在长列表里点开一条分享详情再返回，
// 就找不到刚才看到的位置了
let filesScrollY = 0, filesScrollPath = '';
function switchView(name) {
  if (curView === 'files' && name !== 'files') {
    filesScrollY = window.scrollY;
    filesScrollPath = state.curPath;
    fileViewRequest?.abort();
    clearSearch();
  }
  curView = name;
  try { localStorage.setItem('fh-view', name); } catch (e) {}
  $$('.view').forEach(v => v.classList.add('hidden'));
  const target = $('#view-' + name);
  if (target) target.classList.remove('hidden');
  $$('.nav-item[data-view]').forEach(b => {
    const active = b.dataset.view === name;
    b.classList.toggle('active', active);
    if (active) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  setMobileNav(false);
  // 文件搜索只出现在文件视图。
  const inFiles = name === 'files';
  const tb = $('#topbar');
  if (tb) tb.classList.toggle('hidden', !inFiles);
  window.scrollTo(0, 0);
  if (name === 'shares') { loadShares(); loadStats(); }
  // 进入视图用服务端的缓存结果；「检查更新」按钮才强制回源——每次切到这个页面都去
  // 打一次 GitHub，服务器连不上时要空等到超时才出内容
  if (name === 'update') loadVersionInfo(false);
  if (name === 'security') { loadSessionsList(); loadGeoKeyStatus(); }
  if (name === 'chdir') enterChdirView();
  if (name === 'tidy') enterTidyView();
  if (name === 'trash') loadTrash();
  if (name === 'files') loadList(state.curPath).then(restoreFilesScroll);
}
// 回到文件视图且目录没变：恢复离开时的滚动位置（换了目录就不该再定位到旧位置）
function restoreFilesScroll() {
  if (curView !== 'files' || pageState.signal?.aborted) return;
  const y = filesScrollY, path = filesScrollPath;
  filesScrollY = 0, filesScrollPath = '';
  if (!(y > 0) || path !== state.curPath) return;
  // 等这一帧把占位行渲染出来、页面重新有足够高度后再定位
  requestAnimationFrame(() => window.scrollTo(0, y));
}
// 所有带 data-view 的导航项统一走视图切换
$$('.nav-item[data-view]').forEach(b => b.addEventListener('click', () => switchView(b.dataset.view)));
on('#btn-logout', 'click', async () => {
  try { await api(BASE + '/api/logout', { method: 'POST' }); } catch (e) {}
  location.href = BASE + '/login';
});

/* ---------------- 目录浏览器（内嵌，无弹窗） ---------------- */
const dirState = { cur: '' }; // 修改目录视图 / 设置页浏览的当前目录
// 在指定 crumb/list 容器里渲染 st.cur 目录的子目录浏览（st 缺省用 dirState）
async function loadDir(p, crumbSel, listSel, st) {
  st = st || dirState;
  st.cur = p;
  // 移动选择器的「目标目录」标签要随当前目录实时变化：
  // openMovePicker 只在打开时写过一次 '…'，此后无人更新，用户点「移动到当前目录」
  // 时完全看不见落点是哪里（真正生效的是 moveState.cur）
  if (st === moveState) {
    const tg = $('#move-target');
    if (tg) tg.textContent = p || (state.rootDir ? state.rootDir + '（根）' : '未选择目录');
  }
  const d = await api(BASE + '/api/browse?path=' + encodeURIComponent(p));
  if (!d) return;
  const c = $(crumbSel), list = $(listSel);
  if (!c || !list) return;
  c.innerHTML = '';
  if (d.path) {
    const parts = d.path.split(/[\\/]/).filter(Boolean);
    let acc = '';
    const mkRoot = document.createElement('button');
    mkRoot.textContent = d.path.startsWith('/') ? '根目录' : '我的电脑';
    mkRoot.addEventListener('click', () => loadDir('', crumbSel, listSel, st));
    c.appendChild(mkRoot);
    parts.forEach((pt, i) => {
      acc = d.path.startsWith('/') ? acc + '/' + pt : (acc ? acc + '\\' + pt : pt + '\\');
      const sep = document.createElement('span'); sep.className = 'sep'; sep.textContent = '›'; c.appendChild(sep);
      const b = document.createElement('button'); b.textContent = pt;
      const target = acc; b.addEventListener('click', () => loadDir(target, crumbSel, listSel, st));
      if (i === parts.length - 1) { b.className = 'cur'; }
      c.appendChild(b);
    });
  } else {
    const s = document.createElement('span'); s.className = 'cur'; s.textContent = '选择磁盘';
    c.appendChild(s);
  }
  list.innerHTML = '';
  if (!d.entries.length) {
    list.innerHTML = `<div class="dir-empty">${esc(d.error || '没有子文件夹')}</div>`;
    return;
  }
  d.entries.forEach(e => {
    const el = document.createElement('div');
    el.className = 'dir-item';
    el.innerHTML = svgDir + `<span>${esc(e.name)}</span>`;
    el.addEventListener('click', () => loadDir(e.path, crumbSel, listSel, st));
    list.appendChild(el);
  });
}

/* ---------------- 修改目录视图 ---------------- */
function enterChdirView() {
  const cur = $('#chdir-current');
  if (cur) cur.textContent = state.rootDir || '（未设置）';
  const inp = $('#chdir-path');
  if (inp) inp.value = state.rootDir || '';
  loadDir(state.rootDir || '', '#dir-crumb', '#dir-list');
}
on('#chdir-go', 'click', () => {
  const v = ($('#chdir-path').value || '').trim();
  if (!v) return toast('请输入路径');
  loadDir(v, '#dir-crumb', '#dir-list');
});
on('#chdir-path', 'keydown', (e) => { if (e.key === 'Enter') $('#chdir-go').click(); });
on('#btn-dir-ok', 'click', () => applyRootDir(dirState.cur));
async function applyRootDir(p) {
  if (!p) return toast('请先在下方浏览并进入目标目录');
  try {
    const r = await api(BASE + '/api/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rootDir: p })
    });
    if (!r) return;
    state.rootDir = r.rootDir;
    // 换了根目录：旧的滚动位置对新目录的列表没有意义
    filesScrollY = 0; filesScrollPath = '';
    state.curPath = '';
    toast('目录已修改');
    switchView('files');
  } catch (e) { toast(e.message); }
}

/* ---------------- 文件表格 ---------------- */
// 排序：文件夹始终在前，同类内按所选维度
function sortEntries(entries) {
  const mode = ($('#sort-select') || {}).value || 'time-desc';
  const dirFirst = (a, b) => (b.isDir - a.isDir);
  const byName = (a, b) => fileNameCollator.compare(a.name, b.name);
  const bySize = (a, b) => (a.size || 0) - (b.size || 0);
  const byTime = (a, b) => (a.mtime || 0) - (b.mtime || 0);
  const key = mode.startsWith('name') ? byName : mode.startsWith('size') ? bySize : byTime;
  const asc = mode.endsWith('asc') ? 1 : -1;
  return entries.slice().sort((a, b) => dirFirst(a, b) || asc * key(a, b));
}
const fileNameCollator = new Intl.Collator('zh-CN', { numeric: true });
function applyFilter(entries) {
  const f = ($('#filter-select') || {}).value || 'all';
  let out = entries;
  if (f === 'file') out = out.filter(e => !e.isDir);
  if (f === 'dir') out = out.filter(e => e.isDir);
  const sz = ($('#size-select') || {}).value || 'all';
  const MB = 1024 * 1024, GB = 1024 * MB;
  if (sz === 'gt-100mb') out = out.filter(e => !e.isDir && (e.size || 0) > 100 * MB);
  if (sz === 'gt-1gb') out = out.filter(e => !e.isDir && (e.size || 0) > GB);
  if (sz === 'lt-1mb') out = out.filter(e => !e.isDir && (e.size || 0) < MB);
  return out;
}
/* ---------------- 类型图标 ---------------- */
const ARC_EXT = ['ZIP','RAR','7Z','TAR','GZ','XZ','BZ2','TGZ','ISO'];
const IMG_EXT = ['PNG','JPG','JPEG','GIF','WEBP','BMP','SVG','ICO','HEIC'];
const VID_EXT = ['MP4','MKV','AVI','MOV','WMV','FLV','WEBM','M4V','TS'];
const AUD_EXT = ['MP3','FLAC','WAV','AAC','OGG','M4A','WMA'];
const DOC_EXT = ['PDF','DOC','DOCX','XLS','XLSX','PPT','PPTX','TXT','MD','CSV','EPUB'];
const KIND_SVG = {
  dir: svgDir,
  arc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8"/><rect x="1" y="3" width="22" height="5" rx="1"/><path d="M10 12h4"/></svg>',
  img: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>',
  vid: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m22 8-6 4 6 4V8z"/><rect x="2" y="6" width="14" height="12" rx="2"/></svg>',
  aud: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
  doc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h6"/></svg>',
  file: svgFile,
};
function typeKind(e) {
  if (e.isDir) return 'dir';
  const ext = fileExt(e.name);
  if (ARC_EXT.includes(ext)) return 'arc';
  if (IMG_EXT.includes(ext)) return 'img';
  if (VID_EXT.includes(ext)) return 'vid';
  if (AUD_EXT.includes(ext)) return 'aud';
  if (DOC_EXT.includes(ext)) return 'doc';
  return 'file';
}
function shareTagFor(rel) {
  const s = sharesMap[rel];
  if (!s) return '<span class="tag">未分享</span>';
  const inner = s.alive
    ? (s.expiresAt ? `<span class="tag blue">已分享 · ${fmtLeft(s.expiresAt)}</span>` : '<span class="tag green">已分享 · 永久</span>')
    : '<span class="tag red">已失效</span>';
  return `<button class="tag-link" type="button" data-jump="${esc(s.token)}" title="查看分享详情">${inner}</button>`;
}
function mkAction(text, cls, fn) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'btn ' + cls; b.textContent = text;
  b.addEventListener('click', (ev) => { ev.stopPropagation(); fn(); });
  return b;
}
// 行内图标按钮：28px 方块，悬停显色并带 title 文字说明，用于紧凑列表的操作列
const icoCopy = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
const icoOpen = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`;
const icoEdit = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z"/></svg>`;
const icoLog = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>`;
const icoTrash = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>`;
const icoPin = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>`;
const icoShare = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7M12 3v13m-4.5-8.5L12 3l4.5 4.5"/></svg>`;
const icoDownload = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m-4-4 4 4 4-4M4 17v3h16v-3"/></svg>`;
const icoMore = `<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>`;
function mkIconBtn(svg, title, cls, fn) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'icon-btn' + (cls ? ' ' + cls : '');
  b.title = title;
  b.setAttribute('aria-label', title);
  b.innerHTML = svg;
  b.addEventListener('click', (ev) => { ev.stopPropagation(); fn(); });
  return b;
}
function showFileStatus(title, description, label, action) {
  $('#empty').classList.remove('hidden');
  $('.table-wrap').classList.add('hidden');
  $('#gallery').classList.add('hidden');
  $('#empty-title').textContent = title;
  $('#empty-description').textContent = description;
  const button = $('#empty-action');
  button.textContent = label || '';
  button.onclick = action || null;
  button.classList.toggle('hidden', !label);
}

function resetFileFilters() {
  for (const id of ['#filter-select', '#size-select']) {
    $(id).value = 'all';
    try { localStorage.setItem('fh-' + id.slice(1), 'all'); } catch (e) {}
  }
  if (state.searching && searchResults) renderTable(searchResults, { search: true });
  else loadList(state.curPath);
}

function renderTable(entries, opts) {
  const searchMode = !!(opts && opts.search);
  const shown = searchMode ? applyFilter(sortEntries(entries)) : entries;
  const list = $('#list');
  if (!list) return;
  $('#file-layout').classList.toggle('hidden', searchMode);
  $('#empty').classList.add('hidden');
  if (searchMode) {
    // 搜索结果量小（SEARCH_LIMIT 限制）：客户端排序筛选 + 全量渲染。
    // 搜索结果固定渲染进表格：强制显示表格并隐藏相册（否则结果进了一个
    // 仍被隐藏的容器，页面上什么都看不到）
    pageState = { items: shown, total: shown.length, hasMore: false, loading: false, search: true };
    $('.table-wrap').classList.remove('hidden');
    $('#gallery').classList.add('hidden');
    list.replaceChildren(...shown.map(e => buildRow(e, true)));
  } else {
    pageState.search = false;
    if (galleryOn) renderGallery();
    else renderVirtual();
  }
  if (!shown.length) {
    const filtered = $('#filter-select').value !== 'all' || $('#size-select').value !== 'all';
    if (filtered) showFileStatus('没有符合筛选条件的文件', '清除筛选条件后重新查看。', '清除筛选', resetFileFilters);
    else if (searchMode) showFileStatus('没有找到文件', '请尝试其他关键词。');
    else showFileStatus('这是一个空文件夹', '选择文件，或将文件拖到此页面。', '上传文件', () => $('#btn-upload').click());
  }
  $('#files-card').setAttribute('aria-busy', 'false');
  const ci = $('#count-info');
  if (ci) ci.textContent = searchMode ? `共 ${pageState.items.length} 个结果` : `共 ${pageState.total || pageState.items.length} 项`;
  updateBatchUI();
}

/* ---------------- 相册视图 ----------------
   图片文件夹的缩略图网格：服务端仍只吐原始文件字节，<img loading=lazy>
   让浏览器只拉取滚入视口的图片（客户端渲染，零服务端加工） */
let galleryOn = false;
try { galleryOn = localStorage.getItem('fh-gallery') === '1'; } catch (e) {}

// syncListContainer 统一同步「表格 / 相册」两个容器的互斥可见性。
// 必须在 renderVirtual 和 renderGallery 两边都调用：renderGallery 切入相册时
// 会隐藏 .table-wrap，切回列表的 renderVirtual 若不把它恢复，列表就"消失"了
// （数据其实渲染了，容器还是 display:none），只能靠刷新页面恢复——实测踩过的坑
function syncListContainer() {
  const wrap = document.querySelector('.table-wrap');
  const g = $('#gallery');
  if (wrap) wrap.classList.toggle('hidden', galleryOn);
  if (g) g.classList.toggle('hidden', !galleryOn);
}

function applyGalleryBtn() {
  $('#btn-list').setAttribute('aria-pressed', String(!galleryOn));
  $('#btn-gallery').setAttribute('aria-pressed', String(galleryOn));
}

let galleryPage = null, galleryCount = 0;
function renderGallery() {
  const g = $('#gallery');
  if (!g) return;
  syncListContainer();
  if (!galleryOn) return;
  if (galleryPage !== pageState) {
    galleryPage = pageState;
    galleryCount = 0;
    g.replaceChildren();
  }
  g.querySelector('.g-more')?.remove();
  const frag = document.createDocumentFragment();
  pageState.items.slice(galleryCount).forEach(e => {
    const rel = joinPath(e.dirPath || '', e.name);
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'g-tile';
    const kind = typeKind(e);
    const thumb = document.createElement('span');
    thumb.className = 'g-thumb';
    if (!e.isDir && kind === 'img') {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = '';
      img.src = BASE + '/api/download?path=' + encodeURIComponent(rel);
      thumb.appendChild(img);
    } else {
      thumb.innerHTML = `<span class="fi ${kind === 'dir' ? 'dir' : 'k-' + kind}" aria-hidden="true">${KIND_SVG[kind]}</span>`;
    }
    const cap = document.createElement('span');
    cap.className = 'g-name';
    cap.textContent = e.name;
    cap.title = e.isDir ? e.name : `${e.name} · ${fmtSize(e.size)}`;
    tile.appendChild(thumb);
    tile.appendChild(cap);
    tile.addEventListener('click', () => {
      if (e.isDir) { loadList(rel); return; }
      if (extKindOf(e.name)) { openPreview(rel, e.name, e.size); return; }
      location.href = BASE + '/api/download?path=' + encodeURIComponent(rel);
    });
    frag.appendChild(tile);
  });
  galleryCount = pageState.items.length;
  g.appendChild(frag);
  // 分页加载与表格共用同一 loadListMore；此处补一个「加载更多」入口
  if (pageState.hasMore) {
    const more = makeListMoreButton();
    more.classList.add('g-more');
    g.appendChild(more);
  }
}
// 列表/相册统一刷新入口（数据变化后调用）
function refreshListView() {
  if (pageState.search) renderTable(searchResults || [], { search: true });
  else renderTable(pageState.items);
}
function setFileLayout(showGallery) {
  if (galleryOn === showGallery) return;
  galleryOn = showGallery;
  selMap.clear();
  try { localStorage.setItem('fh-gallery', galleryOn ? '1' : '0'); } catch (e) {}
  applyGalleryBtn();
  if (!pageState.loading) refreshListView();
}
on('#btn-list', 'click', () => setFileLayout(false));
on('#btn-gallery', 'click', () => setFileLayout(true));
applyGalleryBtn();

/* ---------------- 虚拟滚动 + 分页加载 ----------------
   大目录（几千项）不再全量渲染 DOM：只保留可见窗口内的行（上下用占位行撑高），
   勾选状态存在 selMap（DOM 复用后勾选必须走数据层），滚动接近底部自动取下一页 */
const PAGE_SIZE = 500;
// 与 CSS .table tbody tr { height:54px } 对应的初始估值（实测行高 54.5，
// td 下边框 1px 未完全计入 box-sizing）。但行高会随视口变化：窄屏下操作按钮换行、
// 文件名换行都会让真实行高变大，固定常数会让虚拟滚动的占位高度与实际不符，
// 表现为滚动时跳行/出现空白。因此渲染后用真实 DOM 校准一次（见 measureRowHeight）。
let VROW = 57;
let pageState = { items: [], total: 0, hasMore: false, loading: false, search: false };
const selMap = new Map(); // rel -> { path, name, isDir }

function buildRow(e, searchMode) {
  const rel = searchMode ? e.path : joinPath(e.dirPath || '', e.name);
  const tr = document.createElement('tr');
  const kind = typeKind(e);
  const typeText = e.isDir ? '文件夹' : fileExt(e.name);
  const preview = !e.isDir && extKindOf(e.name);
  const nameText = esc(e.name);
  const nameBlock = e.isDir || preview
    ? `<button class="name-text name-button" type="button" title="${nameText}">${nameText}</button>`
    : `<div class="name-text dbl-rename" title="${nameText}">${nameText}</div>`;
  const meta = e.isDir ? '文件夹' : fmtSize(e.size);
  const date = fmtTime(e.mtime);
  const selected = selMap.has(rel);
  tr.classList.toggle('row-selected', selected);
  tr.innerHTML = `
    <td class="th-check"><input type="checkbox" class="row-check" aria-label="选择 ${nameText}" data-path="${esc(rel)}"></td>
    <td><div class="td-name">
      <div class="fi ${kind === 'dir' ? 'dir' : 'k-' + kind}">${KIND_SVG[kind]}</div>
      <div class="main-col">${nameBlock}</div>
    </div></td>
    <td class="cell-dim cell-type">${esc(typeText)}</td>
    <td class="cell-dim cell-size">${e.isDir ? '—' : meta}</td>
    <td class="cell-dim cell-time">${date}</td>
    <td class="cell-share">${shareTagFor(rel)}</td>
    <td class="th-actions"><div class="cell-actions"></div></td>`;
  const caption = document.createElement('span');
  caption.className = searchMode ? 'path-sub' : 'mobile-meta';
  caption.textContent = searchMode ? e.path : `${meta} · ${date}`;
  if (searchMode) caption.title = e.path;
  tr.querySelector('.main-col').append(caption);
  // 勾选状态来自 selMap：虚拟滚动下 DOM 只保留可见行，勾选必须存数据层
  const cb = tr.querySelector('.row-check');
  if (cb) {
    cb.checked = selected;
    cb.addEventListener('change', () => {
      if (cb.checked) selMap.set(rel, { path: rel, name: e.name, isDir: !!e.isDir });
      else selMap.delete(rel);
      tr.classList.toggle('row-selected', cb.checked);
      updateBatchUI();
    });
  }
  const actions = tr.querySelector('.cell-actions');
  const open = e.isDir ? () => loadList(rel) : preview ? () => openPreview(rel, e.name, e.size) : null;
  const rename = () => renameItem(rel, e.name);
  const share = () => openShare(rel, e.name, e.isDir ? null : e.size);
  const download = () => { location.href = BASE + '/api/download?path=' + encodeURIComponent(rel); };
  const name = tr.querySelector('.name-text');
  if (open) name.addEventListener('click', open);
  else name.addEventListener('dblclick', rename);
  if (!e.isDir) actions.append(mkIconBtn(icoDownload, '下载', 'row-quick', download));
  actions.append(mkIconBtn(icoShare, '分享', 'row-quick', share));
  const more = mkIconBtn(icoMore, '更多操作', 'row-more', () => {
    const options = [];
    if (open) options.push([e.isDir ? '打开文件夹' : '预览', open]);
    if (!e.isDir) options.push(['下载', download]);
    options.push(['分享', share], ['重命名', rename], ['移动', () => moveItem(rel, e.name, e.isDir)],
      ['移入回收站', () => delItem(rel, e.name, e.isDir), 'btn-danger']);
    showRowMenu(more, e.name, options);
  });
  more.setAttribute('aria-haspopup', 'dialog');
  more.setAttribute('aria-label', `${e.name}的更多操作`);
  actions.append(more);
  return tr;
}

function showRowMenu(anchor, label, options) {
  const dialog = $('#row-menu');
  $('#row-menu-title').textContent = label;
  const actions = $('#row-menu-actions');
  actions.replaceChildren(...options.map(([text, action, style = '']) =>
    mkAction(text, 'row-menu-button ' + style, () => { dialog.close(); action(); })
  ));
  dialog.showModal();
  const rect = anchor.getBoundingClientRect();
  const x = Math.max(12, rect.right - dialog.offsetWidth);
  const y = Math.max(12, Math.min(rect.bottom + 6, window.innerHeight - dialog.offsetHeight - 12));
  dialog.style.setProperty('--menu-x', `${x}px`);
  dialog.style.setProperty('--menu-y', `${y}px`);
  actions.firstElementChild.focus();
}
on('#row-menu-close', 'click', () => $('#row-menu').close());
on('#row-menu', 'click', e => { if (e.target === e.currentTarget) e.currentTarget.close(); });

// 只渲染可见窗口内的行，上下用占位行撑出完整滚动高度
let renderedRange = null;
function renderVirtual(depth, scrolling = false) {
  const list = $('#list');
  if (!list || pageState.search || (pageState.loading && !pageState.items.length) || !$('#empty').classList.contains('hidden')) return;
  syncListContainer();
  const items = pageState.items || [];
  if (!items.length) { renderedRange = null; list.innerHTML = ''; return; }
  const rect = list.getBoundingClientRect();
  const top = Math.max(0, -rect.top);
  const first = Math.min(items.length - 1, Math.max(0, Math.floor(top / VROW) - 5));
  const count = Math.ceil(window.innerHeight / VROW) + 10;
  const last = Math.min(items.length, first + count);
  if (scrolling && renderedRange?.items === items && renderedRange.first === first && renderedRange.last === last) return;
  renderedRange = { items, first, last };
  const frag = document.createDocumentFragment();
  if (first > 0) frag.appendChild(vSpacer(first * VROW));
  for (let i = first; i < last; i++) frag.appendChild(buildRow(items[i], false));
  if (last < items.length) frag.appendChild(vSpacer((items.length - last) * VROW));
  else if (pageState.hasMore) frag.appendChild(vMoreRow());
  list.innerHTML = '';
  list.appendChild(frag);
  // 用真实行高校准一次（只允许递归一层，避免来回抖动）
  const before = VROW;
  measureRowHeight(list);
  if (VROW !== before && !depth) renderVirtual(1);
}

// measureRowHeight 量出真实行高，偏差超过 1px 才采纳（避免亚像素抖动导致反复重排）
function measureRowHeight(list) {
  const tr = list.querySelector('tr:not(.vspace):not(.vmore)');
  if (!tr) return;
  const h = tr.getBoundingClientRect().height;
  if (h > 20 && Math.abs(h - VROW) > 1) VROW = h;
}
function vSpacer(h) {
  const tr = document.createElement('tr');
  tr.className = 'vspace';
  const td = document.createElement('td');
  td.colSpan = 7;
  td.style.height = h + 'px';
  tr.appendChild(td);
  return tr;
}
function vMoreRow() {
  const tr = document.createElement('tr');
  tr.className = 'vmore';
  const td = document.createElement('td');
  td.colSpan = 7;
  td.append(makeListMoreButton());
  tr.append(td);
  return tr;
}
function makeListMoreButton() {
  const button = mkAction('', 'btn-soft mini list-more', () => loadListMore(true));
  updateListMoreButton(button);
  return button;
}
function updateListMoreButton(button) {
  const { loading, loadFailed, items, total } = pageState;
  button.textContent = loading ? '正在加载…' : loadFailed ? '加载失败，点击重试' : `加载更多 · ${items.length} / ${total}`;
  button.setAttribute('aria-disabled', String(loading));
  button.setAttribute('aria-busy', String(loading));
}
let vRaf = 0;
function scheduleVirtual() {
  // 相册模式：可见视图不依赖表格虚拟滚动，避免每帧空转重建隐藏的表格
  if (curView !== 'files' || pageState.search || galleryOn || vRaf) return;
  vRaf = requestAnimationFrame(() => { vRaf = 0; if (curView === 'files') renderVirtual(0, true); });
}
window.addEventListener('scroll', () => { scheduleVirtual(); loadListMore(false); }, { passive: true });
window.addEventListener('resize', () => { renderedRange = null; scheduleVirtual(); });
async function refreshShares() {
  try {
    const d = await api(BASE + '/api/shares?summary=1');
    if (!d) return;
    const m = Object.create(null);
    d.shares.forEach(s => {
      const old = m[s.relPath];
      if (!old) { m[s.relPath] = s; return; }
      // 同一文件存在多条分享记录时：优先保留有效的；同样有效（或都失效）时保留最新创建的，
      // 否则重新生成分享后表格状态列仍显示旧记录
      if (old.alive !== s.alive) {
        if (s.alive) m[s.relPath] = s;
      } else if ((s.createdAt || 0) > (old.createdAt || 0)) {
        m[s.relPath] = s;
      }
    });
    sharesMap = m;
  } catch (e) {}
}
// 目录首页、续页和搜索共用当前视图的取消信号。
let fileViewRequest = null;
function startFileViewRequest() {
  fileViewRequest?.abort();
  fileViewRequest = new AbortController();
  return fileViewRequest.signal;
}

async function loadList(p) {
  if (curView !== 'files') return;
  clearSearch();
  const signal = startFileViewRequest();
  state.curPath = p || '';
  renderCrumb(state.curPath);
  try { localStorage.setItem('fh-path', state.curPath); } catch (e) {}
  selMap.clear();
  pageState = { items: [], names: new Set(), total: 0, hasMore: false, loading: true,
    search: false, path: state.curPath, offset: 0, signal };
  $('#count-info').textContent = '正在读取…';
  $('#files-card').setAttribute('aria-busy', 'true');
  $('#file-layout').classList.remove('hidden');
  showFileStatus('正在读取文件', '');
  updateBatchUI();
  try {
    const d = await fetchList(0, state.curPath, signal);
    if (signal.aborted) return;
    if (!d) { pageState.loading = false; return; }
    renderCrumb(d.path);
    d.entries.forEach(e => { e.dirPath = d.path; });
    pageState.items = d.entries;
    pageState.names = new Set(d.entries.map(e => e.name));
    pageState.offset = d.entries.length;
    pageState.total = d.total != null ? d.total : d.entries.length;
    pageState.hasMore = !!d.hasMore;
    pageState.loading = false;
    renderTable(pageState.items);
  } catch (e) {
    if (signal.aborted) return;
    pageState.loading = false;
    // 恢复的目录可能已被改名/删除（400/404）：自动回根目录自愈，
    // 不再停留 在空白表格上且 fh-path 永不清除的旧状态
    if (state.curPath && (e.status === 400 || e.status === 404)) {
      try { localStorage.removeItem('fh-path'); } catch (err) {}
      toast('原目录不可访问，已返回根目录');
      return loadList('');
    }
    $('#count-info').textContent = '读取失败';
    $('#files-card').setAttribute('aria-busy', 'false');
    showFileStatus('无法读取文件', e.message, '重试', () => loadList(state.curPath));
  }
}
// 带排序/筛选/分页参数拉取目录（服务端排序保证跨页次序稳定）。
// path 显式传入：追加下一页时锁定发起时的目录，中途切目录不会串页
function fetchList(offset, path, signal) {
  const q = new URLSearchParams();
  q.set('path', path != null ? path : state.curPath);
  q.set('offset', String(offset));
  q.set('limit', String(PAGE_SIZE));
  q.set('sort', (($('#sort-select') || {}).value) || 'time-desc');
  q.set('filter', (($('#filter-select') || {}).value) || 'all');
  q.set('size', (($('#size-select') || {}).value) || 'all');
  return api(BASE + '/api/list?' + q.toString(), { signal });
}
// 追加下一页（滚动接近底部自动触发；force 供「点击加载更多」）
async function loadListMore(force) {
  const page = pageState;
  if (curView !== 'files' || state.searching || page.loading || !page.hasMore || page.signal.aborted) return;
  if (!force && (page.loadFailed || window.innerHeight + window.scrollY < document.body.scrollHeight - 600)) return;
  const restoreFocus = document.activeElement.matches('.list-more');
  page.loading = true;
  $$('.list-more').forEach(updateListMoreButton);
  try {
    // 偏移量必须按「服务端返回的条数」推进，不能用本地已去重的 items.length：
    // 期间目录里有增删时服务端排序会整体位移，用 items.length 会跳行/重复，
    // items 永远追不上 total，「加载更多」卡住
    const d = await fetchList(page.offset, page.path, page.signal);
    if (page.signal.aborted) return;
    if (d && d.entries) {
      page.offset += d.entries.length;
      d.entries.forEach(e => {
        e.dirPath = d.path;
        if (page.names.has(e.name)) return;
        page.names.add(e.name);
        page.items.push(e);
      });
      page.total = d.total != null ? d.total : page.items.length;
      page.hasMore = !!d.hasMore;
      page.loading = false;
      page.loadFailed = false;
      if (galleryOn) renderGallery(); else renderVirtual();
      if (restoreFocus && document.activeElement === document.body) {
        const more = $(galleryOn ? '#gallery .list-more' : '#list .list-more');
        (more || $('#count-info')).focus({ preventScroll: true });
      }
      const ci = $('#count-info');
      if (ci) ci.textContent = `共 ${page.total} 项`;
      updateBatchUI();
    }
  } catch (e) {
    if (!page.signal.aborted) {
      page.loadFailed = true;
      toast(e.message || '暂时无法加载更多文件', 'error');
    }
  } finally {
    page.loading = false;
    if (page === pageState && !page.signal.aborted) $$('.list-more').forEach(updateListMoreButton);
  }
}

/* ---------------- 面包屑 ---------------- */
function renderCrumb(p) {
  const c = $('#crumb'); if (!c) return;
  c.replaceChildren();
  c.classList.toggle('hidden', !p);
  const title = $('#page-title');
  const parts = p.split('/').filter(Boolean);
  title.textContent = parts.at(-1) || '所有文件';
  if (!parts.length) return;
  const root = document.createElement('button');
  root.type = 'button';
  root.textContent = '所有文件';
  root.addEventListener('click', () => loadList(''));
  c.appendChild(root);
  parts.forEach((seg, i) => {
    const sep = document.createElement('span');
    sep.className = 'sep'; sep.textContent = '›'; sep.setAttribute('aria-hidden', 'true');
    const current = i === parts.length - 1;
    const part = document.createElement(current ? 'span' : 'button');
    part.textContent = seg;
    if (current) {
      part.className = 'cur';
      part.setAttribute('aria-current', 'location');
    } else {
      part.type = 'button';
      part.addEventListener('click', () => loadList(parts.slice(0, i + 1).join('/')));
    }
    c.append(sep, part);
  });
}

/* ---------------- 搜索 ---------------- */
let searchTimer = null, searchResults = null;
on('#search-input', 'input', (e) => {
  clearTimeout(searchTimer);
  if (!e.target.value.trim()) {
    if (state.searching) loadList(state.curPath);
    return;
  }
  state.searching = true;
  searchResults = null;
  fileViewRequest?.abort();
  searchTimer = setTimeout(runSearch, 350);
});
// 记住排序/筛选选择：刷新后保持上次的列表视图偏好（纯前端，无服务端开销）
['#sort-select', '#filter-select', '#size-select'].forEach(sel => {
  const el = $(sel);
  if (!el) return;
  const key = 'fh-' + sel.slice(1);
  try {
    const saved = localStorage.getItem(key);
    if (saved && [...el.options].some(o => o.value === saved)) el.value = saved;
  } catch (e) {}
  el.addEventListener('change', () => { try { localStorage.setItem(key, el.value); } catch (e) {} });
});
// 「/」聚焦搜索框（桌面效率键）；输入框内 Esc 清空搜索
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && document.activeElement !== $('#search-input')) {
    const tag = (document.activeElement || {}).tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    e.preventDefault();
    const si = $('#search-input');
    if (si) si.focus();
  }
});
on('#search-input', 'keydown', (e) => {
  if (e.key === 'Escape' && e.target.value) {
    e.stopPropagation();
    loadList(state.curPath);
  }
});
async function runSearch() {
  const si = $('#search-input');
  const q = si ? si.value.trim() : '';
  if (!q || curView !== 'files') return;
  const signal = startFileViewRequest();
  const sc = $('#search-clear'); if (sc) sc.classList.remove('hidden');
  const title = $('#page-title'); title.textContent = '搜索结果';
  const crumb = $('#crumb');
  crumb.textContent = `搜索“${q}”`;
  crumb.classList.remove('hidden');
  $('.files-head .actions-row').classList.add('hidden');
  $('#file-layout').classList.add('hidden');
  $('#files-card').setAttribute('aria-busy', 'true');
  $('#count-info').textContent = '正在搜索…';
  selMap.clear();
  updateBatchUI();
  showFileStatus('正在搜索文件', '');
  try {
    const d = await api(BASE + '/api/search?q=' + encodeURIComponent(q), { signal });
    if (!d || signal.aborted) return;
    searchResults = d.results;
    if (d.truncated) crumb.textContent += ' · 已达上限，请细化关键词';
    // 切换可见行集时必须清空选择：selMap 原先只在 loadList / 取消选择里清空，
    // 于是「在 A 目录勾了几行 → 去搜索」后批量栏仍显示已选 N 项，
    // 而显示的行一个都没勾上，此时点批量删除/批量分享/打包下载
    // 作用的是用户已经看不见的 A 目录路径
    selMap.clear();
    updateBatchUI();
    renderTable(searchResults, { search: true });
  } catch (e) {
    if (signal.aborted) return;
    $('#count-info').textContent = '搜索失败';
    $('#files-card').setAttribute('aria-busy', 'false');
    showFileStatus('无法完成搜索', e.message, '重试', runSearch);
  }
}
function clearSearch() {
  clearTimeout(searchTimer);
  searchResults = null;
  state.searching = false;
  const si = $('#search-input'); if (si) si.value = '';
  const sc = $('#search-clear'); if (sc) sc.classList.add('hidden');
  $('.files-head .actions-row').classList.remove('hidden');
}
on('#search-clear', 'click', () => loadList(state.curPath));
['#sort-select', '#filter-select', '#size-select'].forEach(sel => {
  on(sel, 'change', () => {
    if (!state.searching) return loadList(state.curPath);
    if (!searchResults) return;
    selMap.clear();
    renderTable(searchResults, { search: true });
  });
});

/* ---------------- 重命名 / 删除 / 新建文件夹 ---------------- */
const dirNameOf = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
async function doMove(from, to, label) {
  if (!to || to === from) return;
  // 只拦「.. / . / 空的路径段」。旧实现按子串查 ".."：文件名里带两个点的
  // （报告..终版.docx、v1..2.txt）一律被当成路径穿越拒掉，这类文件根本没法重命名
  if (to.split('/').some(seg => seg === '..' || seg === '.' || seg === '')) return toast('名称或路径不合法');
  try {
    await api(BASE + '/api/move', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to })
    });
    toast(label + '完成'); await refreshShares(); loadList(state.curPath);
  } catch (e) { toast(e.message); }
}
// 重命名：只改名字，保持在原目录
async function renameItem(rel, name) {
  const newName = await askText('重命名', name, '新的名称');
  if (newName === null || !newName || newName === name) return;
  const dir = dirNameOf(rel);
  await doMove(rel, dir ? dir + '/' + newName : newName, '重命名');
}
// 移动：弹出文件夹选择器（复用目录浏览器），不手填路径
const moveState = { cur: '' };
let moveCb = null;
function openMovePicker(startAbs, title, cb) {
  moveCb = cb;
  const m = $('#move-modal');
  if (!m) return;
  const t = $('#move-title');
  if (t) t.textContent = title;
  const tg = $('#move-target');
  if (tg) tg.textContent = '…';
  m.classList.remove('hidden');
  loadDir(startAbs || '', '#move-crumb', '#move-list', moveState);
}
// 绝对路径 -> 相对根目录；不在根目录内返回 null。
// 判定必须落在「路径段边界」上：根目录 /srv/files 与兄弟目录 /srv/files2 前半段相同，
// 只用 startsWith 会把 /srv/files2 当成根内路径、切出 "2" —— 在移动选择器里选了
// 兄弟目录，文件被静默移进根目录下一个叫 "2" 的位置
function absToRel(abs) {
  const strip = (s) => (s || '').replace(/[\\/]+$/, '');
  const root = strip(state.rootDir), r = strip(abs);
  if (!root || !r) return null;
  // Windows / macOS 文件系统大小写不敏感：用户手输或浏览回来的路径，
  // 大小写未必与配置里的根目录一致
  const ci = state.platform === 'windows' || state.platform === 'darwin';
  const a = ci ? r.toLowerCase() : r, b = ci ? root.toLowerCase() : root;
  if (a !== b && !a.startsWith(b)) return null;
  // 根目录之后必须紧跟分隔符（或到此为止），否则只是前缀同名的兄弟目录
  const rest = r.slice(root.length);
  if (rest && !/^[\\/]/.test(rest)) return null;
  return rest.replace(/^[\\/]+/, '');
}
on('#move-ok', 'click', () => {
  const m = $('#move-modal');
  if (m) m.classList.add('hidden');
  if (moveCb) moveCb(moveState.cur);
});
async function moveItem(rel, name, isDir) {
  const startAbs = joinPath(state.rootDir || '', dirNameOf(rel));
  openMovePicker(startAbs, `移动「${name}」到…`, (abs) => {
    const dir = absToRel(abs);
    if (dir === null) return toast('请选择根目录内的文件夹');
    if (dir === dirNameOf(rel)) return toast('目标目录与当前目录相同');
    if (isDir && (dir === rel || dir.startsWith(rel + '/'))) return toast('不能移动到其自身内部');
    doMove(rel, dir ? dir + '/' + name : name, '移动');
  });
}
async function delItem(rel, name, isDir) {
  const ok = await askConfirm('删除确认', `确定删除「${name}」？${isDir ? '将包含其中所有文件，' : ''}删除后进入回收站，可随时恢复。`);
  if (!ok) return;
  try {
    await api(BASE + '/api/item?path=' + encodeURIComponent(rel), { method: 'DELETE' });
    toast('已移入回收站'); await refreshShares(); loadList(state.curPath);
  } catch (e) { toast(e.message); }
}
function getChecked() {
  return Array.from(selMap.values());
}

/* ---------------- 选中状态 / 批量操作 ---------------- */
let zipPreparing = false;
let batchOperation = null;
if ('ResizeObserver' in window) {
  new ResizeObserver(([entry]) => {
    // 手机批量栏贴底，给表格末尾预留实际换行后的高度。
    const height = entry.target.offsetHeight;
    $('#view-files').style.setProperty('--batch-space', `${height ? height + 12 : 0}px`);
  }).observe($('#batch-bar'));
}
function updateBatchUI() {
  const selected = selMap.size;
  const bar = $('#batch-bar');
  if (bar) bar.classList.toggle('hidden', selected === 0);
  const bc = $('#batch-count');
  if (bc) bc.textContent = selected;
  const bs = $('#btn-share-new');
  if (bs) bs.classList.toggle('hidden', selected !== 1);
  const batchShare = $('#batch-share');
  if (batchShare) batchShare.classList.toggle('hidden', selected < 2);
  const bz = $('#batch-zip');
  if (bz) {
    bz.disabled = selected === 0 || zipPreparing || !!batchOperation;
    bz.textContent = zipPreparing ? '正在准备 ZIP…' : '下载 ZIP';
    bz.setAttribute('aria-busy', String(zipPreparing));
  }
  for (const [id, label] of [['#batch-move', '移动'], ['#batch-del', '移入回收站']]) {
    const button = $(id);
    const active = batchOperation?.id === id;
    button.disabled = !!batchOperation;
    button.textContent = active ? `${batchOperation.done} / ${batchOperation.total} · ${label}中…` : label;
    button.setAttribute('aria-busy', String(active));
  }
  bs.disabled = batchShare.disabled = !!batchOperation;
  const ca = $('#check-all');
  if (ca) {
    const total = pageState.items ? pageState.items.length : 0;
    ca.checked = total > 0 && selected >= total;
    ca.indeterminate = selected > 0 && selected < total;
  }
}
function syncRowChecks() {
  $$('#list .row-check').forEach(row => {
    row.checked = selMap.has(row.dataset.path);
    row.closest('tr').classList.toggle('row-selected', row.checked);
  });
  updateBatchUI();
}
on('#check-all', 'change', () => {
  const on_ = $('#check-all').checked;
  if (on_) {
    (pageState.items || []).forEach(e => {
      const rel = pageState.search ? e.path : joinPath(e.dirPath || '', e.name);
      selMap.set(rel, { path: rel, name: e.name, isDir: !!e.isDir });
    });
    // 分页未取完时勾选框看起来是「全选」，实际只覆盖已加载的那几百行：
    // 3000 项的目录里点批量删除/分享，用户以为作用于整个目录。
    // 后端每页 PAGE_SIZE=500、上限 5000，这个落差是常态而非边角
    if (pageState.hasMore) {
      toast(`仅选中已加载的 ${selMap.size} 项，该目录还有未加载的内容`);
    }
  } else {
    selMap.clear();
  }
  syncRowChecks();
});
on('#batch-clear', 'click', () => {
  selMap.clear();
  syncRowChecks();
});
on('#btn-share-new', 'click', () => {
  const sel = getChecked();
  if (!sel.length) return toast('请先勾选要分享的文件或文件夹');
  if (sel.length > 1) return toast('已选中多项，请使用「批量创建分享」');
  openShare(sel[0].path, sel[0].name, null);
});
// 批量创建分享：逐个用默认配置（1 天 / 不限次 / 直链）创建，结果面板列出全部链接；
// 文件夹也可批量分享（访问时自动打包 ZIP）
on('#batch-share', 'click', async () => {
  const files = getChecked();
  if (!files.length) return toast('请先勾选要分享的文件或文件夹');
  const box = $('#batch-links');
  if (box) box.innerHTML = `<div class="mgr-empty">正在创建 0/${files.length} …</div>`;
  const bm = $('#batch-modal');
  if (bm) bm.classList.remove('hidden');
  const results = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (box) box.innerHTML = `<div class="mgr-empty">正在创建 ${i + 1}/${files.length} …</div>`;
    try {
      const r = await api(BASE + '/api/share', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: f.path, expireSeconds: 86400, maxDownloads: 0, scheme: 'auto', mode: 'direct' })
      });
      if (r) results.push({ name: f.name, url: buildUrl(r.share.token, 'auto', ''), ok: true });
      else results.push({ name: f.name, url: '', ok: false });
    } catch (e) {
      results.push({ name: f.name, url: '', ok: false, err: e.message });
    }
  }
  if (box) {
    box.innerHTML = results.map((r, i) => `
      <div class="batch-link-item">
        <div class="mgr-name">${esc(r.name)}</div>
        ${r.ok
          ? `<div class="batch-url"><code>${esc(r.url)}</code></div>`
          : `<div class="batch-url"><span class="tag red">失败${r.err ? '：' + esc(r.err) : ''}</span></div>`}
      </div>`).join('');
  }
  const copyAll = $('#batch-copy-all');
  if (copyAll) {
    const text = results.filter(r => r.ok).map(r => `${r.name}\n${r.url}`).join('\n\n');
    copyAll.style.display = results.some(r => r.ok) ? '' : 'none';
    copyAll.onclick = async () => { toast(await copyText(text) ? '已复制全部链接' : '复制失败'); };
  }
  await refreshShares(); loadList(state.curPath);
});
on('#batch-close', 'click', () => { const m = $('#batch-modal'); if (m) m.classList.add('hidden'); });

async function runBatchFileOperation(id, label, files, apply) {
  if (batchOperation) return;
  const operation = { id, done: 0, total: files.length };
  batchOperation = operation;
  updateBatchUI();
  let succeeded = 0, failed = 0;
  try {
    for (const item of files) {
      try {
        const result = await apply(item);
        if (result === null) return; // 登录失效或根目录已变更，api 已处理页面状态。
        if (result) succeeded++; else failed++;
      } catch (e) { failed++; }
      operation.done++;
      updateBatchUI();
    }
    toast(`${label}完成：成功 ${succeeded} 项${failed ? `，失败 ${failed} 项` : ''}`, failed ? 'error' : 'success');
    await refreshShares();
    await loadList(state.curPath);
  } finally {
    batchOperation = null;
    updateBatchUI();
  }
}

// 批量移动：文件夹选择器
on('#batch-move', 'click', () => {
  const sel = getChecked();
  if (!sel.length) return;
  const startAbs = joinPath(state.rootDir || '', state.curPath || '');
  openMovePicker(startAbs, `移动 ${sel.length} 项到…`, async (abs) => {
    const dir = absToRel(abs);
    if (dir === null) return toast('请选择根目录内的文件夹', 'error');
    await runBatchFileOperation('#batch-move', '移动', sel, item => {
      if (item.isDir && (dir === item.path || dir.startsWith(item.path + '/'))) return false;
      return api(BASE + '/api/move', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: item.path, to: joinPath(dir, item.name) })
      });
    });
  });
});
// 批量删除
on('#batch-del', 'click', async () => {
  const sel = getChecked();
  if (!sel.length) return;
  if (!(await askConfirm('批量删除', `确定删除选中的 ${sel.length} 项？删除后进入回收站，可随时恢复。`))) return;
  await runBatchFileOperation('#batch-del', '移入回收站', sel, item =>
    api(BASE + '/api/item?path=' + encodeURIComponent(item.path), { method: 'DELETE' }));
});
// 将 ZIP 流交给浏览器的下载管理器，避免在页面内构造整包 Blob。
on('#batch-zip', 'click', async () => {
  if (zipPreparing) return;
  const sel = getChecked();
  if (!sel.length) return toast('请先勾选要打包的内容');
  zipPreparing = true;
  updateBatchUI();
  try {
    const r = await api(BASE + '/api/zip/prepare', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: sel.map(s => s.path) })
    });
    if (!r) return;
    const a = document.createElement('a');
    a.href = BASE + '/api/zip?ticket=' + encodeURIComponent(r.ticket);
    a.download = '';
    document.body.appendChild(a); a.click(); a.remove();
    toast('已请求下载 ZIP，请在浏览器的下载列表查看进度');
  } catch (e) { toast(e.message, 'error'); }
  finally { zipPreparing = false; updateBatchUI(); }
});
// 点击分享状态标签 → 跳转分享管理并定位该条目
document.addEventListener('click', (e) => {
  const jump = e.target.closest ? e.target.closest('[data-jump]') : null;
  if (!jump) return;
  gotoShareDetail(jump.dataset.jump);
});
async function gotoShareDetail(token) {
  switchView('shares');
  // 等列表真正渲染出这一条再定位。此前是固定等 400ms：机器慢或网络抖动时列表
  // 还没出来，定位落空；快的时候又要白等
  const sel = `[data-token="${token}"]`;
  for (let i = 0; i < 60; i++) {
    const el = document.querySelector(sel);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('flash');
      setTimeout(() => el.classList.remove('flash'), 2000);
      return;
    }
    await new Promise(r => setTimeout(r, 50));
  }
}
async function mkdirAction() {
  const name = await askText('新建文件夹', '', '文件夹名称');
  if (!name) return;
  try {
    await api(BASE + '/api/mkdir?path=' + encodeURIComponent(state.curPath), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name })
    });
    toast('已创建'); loadList(state.curPath);
  } catch (e) { toast(e.message); }
}

/* ---------------- 上传 ----------------
   统一管线 sendFile：小文件走原 multipart 单请求；≥8MB 走分片断点续传
   （init → 逐片 PUT 追加 → complete 原子改名），网络抖动只补缺失分片 */
on('#btn-upload', 'click', () => { const f = $('#file-input'); if (f) f.click(); });
on('#file-input', 'change', (e) => { uploadFiles(e.target.files); e.target.value = ''; });
on('#btn-mkdir', 'click', () => mkdirAction());

const CHUNK_THRESHOLD = 8 * 1024 * 1024; // 超过 8MB 启用分片上传
const CHUNK_SIZE = 4 * 1024 * 1024;      // 每片 4MB
const CHUNK_RETRY = 3;                   // 单片重试次数

// xhrSend Promise 化 XHR；返回解析后的 JSON，非 2xx 抛错（err.status/err.data 带详情）
let currentUploadXhr = null;   // 当前在传的 XHR，供「取消上传」中断
let uploadCancelled = false;   // 取消标志：终止整个上传队列而非仅当前文件
// 进度卡延后 800ms 收起的那个定时器必须可撤销：新一轮上传在 800ms 内开始时，
// mountUploadCancel 因按钮还在而提前返回，随后这个陈旧定时器却把卡片隐藏、
// 并把唯一的「取消」按钮摘掉 —— 队列还在传却再也无法取消
let uploadHideTimer = 0;
function hideUploadCardSoon(card) {
  clearTimeout(uploadHideTimer);
  uploadHideTimer = setTimeout(() => {
    uploadHideTimer = 0;
    if (card) card.classList.add('hidden');
    unmountUploadCancel();
  }, 800);
}
function xhrSend(xhr, body, onProgress) {
  return new Promise((resolve, reject) => {
    if (xhr.upload) xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded, e.total);
    };
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch (e) {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data || {});
      else {
        const err = new Error((data && data.error) || ('请求失败 ' + xhr.status));
        err.status = xhr.status; err.data = data;
        reject(err);
      }
    };
    xhr.onerror = () => reject(new Error('网络错误'));
    xhr.onabort = () => reject(cancelledError());
    currentUploadXhr = xhr;
    xhr.send(body);
  });
}
// 「用户点了取消上传」对应的错误：调用方据 err.cancelled 终止整个队列、不做重试
function cancelledError() {
  const err = new Error('已取消上传');
  err.cancelled = true;
  return err;
}

// uploadSimple 小文件：一次 multipart 直传
async function uploadSimple(file, dirPath, onProgress) {
  const fd = new FormData();
  fd.append('files', file, file.name);
  const xhr = new XMLHttpRequest();
  xhr.open('POST', BASE + '/api/upload?path=' + encodeURIComponent(dirPath));
  return xhrSend(xhr, fd, onProgress);
}

// abortChunkedUpload 上传以失败或取消告终时，让服务端作废会话并删掉已收的分片。
// 不通知的话，分片文件会连同会话在服务器上滞留到 24 小时后才被回收——取消一个
// 几十 GB 的上传，磁盘空间看起来「被吃掉了」，而列表里又看不到这个半成品。
// 不 await：结果不影响前端接下来的提示；keepalive 让页面随即关闭/跳转时请求也能发出
function abortChunkedUpload(id) {
  if (!id) return;
  try {
    fetch(BASE + '/api/upload/chunk?id=' + encodeURIComponent(id), { method: 'DELETE', keepalive: true }).catch(() => {});
  } catch (e) {}
}

// uploadChunked 大文件：init → 逐片顺序追加 → complete。
// 每片从「服务端已收字节数」处续传：409 冲突按服务端进度校正，网络错误重试，
// complete 报分片不完整（400+received）时接回分片循环继续补传，
// 会话丢失（服务重启/目录被删）自动重新 init
async function uploadChunked(file, dirPath, onProgress) {
  const init = await api(BASE + '/api/upload/init', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dir: dirPath, name: file.name, size: file.size })
  });
  let id = init.id, done = 0, restarts = 0, lastProg = 0;
  // 进度只进不退：409/complete 校正回退偏移时避免进度条倒跳
  const prog = (n) => {
    n = Math.min(Math.max(n, lastProg), file.size);
    lastProg = n;
    if (onProgress) onProgress(n, file.size);
  };
  try {
    for (;;) {
      // 「取消上传」可能是在 init 请求期间点的：那时还没有 XHR 可中断，只有标志位。
      // 不在这里补一次检查，整份文件会照常传完，最后还提示「上传已取消：完成 1」
      if (uploadCancelled) throw cancelledError();
      if (done < file.size) {
        const end = Math.min(done + CHUNK_SIZE, file.size);
        let attempt = 0, restart = false;
        for (;;) {
          try {
            const xhr = new XMLHttpRequest();
            xhr.open('PUT', BASE + '/api/upload/chunk?id=' + encodeURIComponent(id) + '&offset=' + done);
            await xhrSend(xhr, file.slice(done, end), (loaded) => prog(done + loaded));
            done = end;
            break;
          } catch (e) {
            if (e.cancelled) throw e; // 用户取消：不再重试
            if (e.status === 409 && e.data && typeof e.data.received === 'number') {
              done = Math.min(e.data.received, file.size); // 按服务端真实进度续传
              break;
            }
            // 终止性失败：单片超限/总超限，服务端已作废会话，重试无意义
            if (e.status === 413 || (e.data && e.data.code === 'ABORTED')) throw e;
            if (e.status === 404 && (e.data && (e.data.code === 'NO_SESSION' || e.data.code === 'NO_DIR'))) {
              if (e.data.code === 'NO_DIR') throw e; // 目录没了，重传也不会成功
              if (++restarts > 3) throw e;
              restart = true;
              break;
            }
            if (++attempt >= CHUNK_RETRY) throw e;
            await new Promise(r => setTimeout(r, 600 * attempt));
          }
        }
        if (restart) {
          const again = await api(BASE + '/api/upload/init', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ dir: dirPath, name: file.name, size: file.size })
          });
          id = again.id; done = 0; prog(0);
        }
        continue;
      }
      // 全部字节已送达，请求落盘生效；分片不完整（校验失败）时按服务端进度补传
      try {
        await api(BASE + '/api/upload/complete?id=' + encodeURIComponent(id), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
        });
        return;
      } catch (e) {
        if (e.data && typeof e.data.received === 'number' && e.data.received < file.size) {
          done = e.data.received;
          continue;
        }
        throw e;
      }
    }
  } catch (e) {
    // 走到这里说明整次上传以失败或取消告终（重试耗尽 / 用户取消 / 服务端已作废会话）
    abortChunkedUpload(id);
    throw e;
  }
}

// sendFile 统一入口：按大小自动选择上传方式
function sendFile(file, dirPath, onProgress) {
  if (file.size >= CHUNK_THRESHOLD) return uploadChunked(file, dirPath, onProgress);
  return uploadSimple(file, dirPath, onProgress);
}

// 多文件顺序上传：进度条按「累计字节 / 总字节」推进，单个失败不阻断后续。
// 上传目录在队列开始时锁定：上传途中点进别的目录，剩余文件仍传进原目录
// （旧版循环内重读 state.curPath，用户以为上传丢了）
async function uploadFiles(files) {
  const arr = Array.from(files || []);
  if (!arr.length) return;
  const dirPath = state.curPath;
  const totalBytes = arr.reduce((s, f) => s + f.size, 0) || 1;
  let sent = 0, ok = 0, fail = 0;
  const failMsgs = [];
  uploadCancelled = false;
  const card = $('#upload-progress');
  if (card) {
    clearTimeout(uploadHideTimer); // 撤销上一轮遗留的隐藏/摘按钮定时器
    card.classList.remove('hidden');
    mountUploadCancel(card);
  }
  const bar = $('#progress-bar'), pp = $('#progress-pct'), pn = $('#progress-name');
  const paint = (n) => {
    const pct = Math.min(100, Math.round(n / totalBytes * 100));
    if (bar) bar.style.width = pct + '%';
    if (pp) pp.textContent = pct + '%';
  };
  for (const f of arr) {
    if (uploadCancelled) break;
    if (pn) pn.textContent = arr.length > 1 ? `上传 ${ok + fail + 1}/${arr.length}：${f.name}` : f.name;
    try {
      await sendFile(f, dirPath, (loaded) => paint(sent + loaded));
      ok++;
    } catch (e) {
      if (e.cancelled) break; // 用户取消：终止整个队列
      fail++;
      failMsgs.push(f.name + (e && e.message ? '：' + e.message : ''));
    }
    sent += f.size;
    paint(sent);
  }
  currentUploadXhr = null;
  hideUploadCardSoon(card);
  if (bar) bar.style.width = '0%';
  if (uploadCancelled) {
    toast(`上传已取消：完成 ${ok}${fail ? '，失败 ' + fail : ''}`);
  } else if (fail) {
    toast(`上传完成：成功 ${ok}，失败 ${fail}（${failMsgs[0] || ''}${failMsgs.length > 1 ? ' 等' : ''}）`);
  } else {
    toast(`上传成功 ${ok} 个文件`);
  }
  loadList(dirPath);
}

// 上传进度卡上的「取消」按钮：中断当前 XHR 并终止队列
function mountUploadCancel(card) {
  if ($('#upload-cancel')) return;
  const btn = document.createElement('button');
  btn.id = 'upload-cancel';
  btn.className = 'btn btn-soft mini';
  btn.style.marginLeft = 'auto';
  btn.textContent = '取消上传';
  btn.addEventListener('click', () => {
    uploadCancelled = true;
    btn.disabled = true;
    btn.textContent = '取消中…';
    try { if (currentUploadXhr) currentUploadXhr.abort(); } catch (e) {}
  });
  const head = card.querySelector('.progress-head');
  if (head) head.appendChild(btn);
}
function unmountUploadCancel() {
  const b = $('#upload-cancel');
  if (b) b.remove();
}

// 拖拽
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  const m = $('#main');
  if (!m || m.classList.contains('hidden')) return;
  e.preventDefault(); dragDepth++; const dm = $('#drop-mask'); if (dm) dm.classList.remove('hidden');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('dragleave', (e) => {
  e.preventDefault(); dragDepth--;
  if (dragDepth <= 0) { dragDepth = 0; const dm = $('#drop-mask'); if (dm) dm.classList.add('hidden'); }
});
window.addEventListener('drop', (e) => {
  const m = $('#main');
  if (!m || m.classList.contains('hidden')) return;
  e.preventDefault(); dragDepth = 0;
  const dm = $('#drop-mask'); if (dm) dm.classList.add('hidden');
  const items = e.dataTransfer.items;
  if (items && items.length && items[0].webkitGetAsEntry) {
    // 拖入目录：遍历 webkitGetAsEntry 树，把目录结构展平成带相对路径的文件列表
    // （与「上传文件夹」同一管线，服务端仍只收普通 multipart）
    const entries = Array.from(items).map(it => {
      try { return it.webkitGetAsEntry && it.webkitGetAsEntry(); } catch (err) { return null; }
    }).filter(Boolean);
    if (entries.some(en => en.isDirectory)) {
      const out = [];
      (async () => {
        for (const en of entries) await walkEntry(en, '', out);
        if (!out.length) return toast('拖入的内容里没有可上传的文件');
        uploadDropped(out);
      })();
      return;
    }
  }
  if (e.dataTransfer.files.length) uploadFiles(e.dataTransfer.files);
});
// 递归展开拖拽条目为 { file, relPath }；relPath 含顶层名（与 webkitRelativePath 一致）
function walkEntry(entry, prefix, out) {
  return new Promise((resolve) => {
    const rel = prefix ? prefix + '/' + entry.name : entry.name;
    if (entry.isFile) {
      entry.file(f => { out.push({ file: f, relPath: rel }); resolve(); }, resolve);
      return;
    }
    if (!entry.isDirectory) return resolve();
    const reader = entry.createReader();
    const all = [];
    const readBatch = () => reader.readEntries(async batch => {
      if (!batch.length) {
        for (const en of all) await walkEntry(en, rel, out);
        resolve();
        return;
      }
      all.push(...batch);
      readBatch(); // readEntries 单次最多返回 100 条，必须读到空为止
    }, resolve);
    readBatch();
  });
}

/* ---------------- 文件夹上传 ----------------
   浏览器 webkitdirectory 递归选中整个文件夹，逐文件上传到对应子目录（后端自动建目录），
   大文件自动走分片断点续传（与普通上传同一 sendFile 管线） */
on('#btn-upload-dir', 'click', () => { const f = $('#dir-input'); if (f) f.click(); });
on('#dir-input', 'change', (e) => { uploadFolder(e.target.files); e.target.value = ''; });
async function uploadFolder(files) {
  const arr = Array.from(files || []).map(f => ({
    file: f, relPath: f.webkitRelativePath || f.name
  }));
  await uploadSequence(arr);
}
// 顺序上传带相对路径的文件列表（[{file, relPath}]，relPath 含目录部分），
// 「上传文件夹」与「拖拽目录上传」共用；进度按累计字节推进
async function uploadSequence(arr) {
  if (!arr.length) return;
  const basePath = state.curPath; // 目录锁定：上传途中切目录不串位（同 uploadFiles）
  const totalBytes = arr.reduce((s, it) => s + (it.file.size || 0), 0) || 1;
  let sent = 0, done = 0, fail = 0;
  uploadCancelled = false;
  const card = $('#upload-progress');
  if (card) {
    clearTimeout(uploadHideTimer); // 撤销上一轮遗留的隐藏/摘按钮定时器
    card.classList.remove('hidden');
    mountUploadCancel(card);
  }
  const bar = $('#progress-bar'), pp = $('#progress-pct'), pn = $('#progress-name');
  const paint = (n) => {
    const pct = Math.min(100, Math.round(n / totalBytes * 100));
    if (bar) bar.style.width = pct + '%';
    if (pp) pp.textContent = pct + '%';
  };
  for (const it of arr) {
    if (uploadCancelled) break;
    const f = it.file, rp = it.relPath || f.name;
    // relPath 形如 "顶层文件夹/子目录/文件名"（含顶层文件夹名，保留以重建目录结构）
    const idx = rp.lastIndexOf('/');
    const sub = idx > 0 ? rp.slice(0, idx) : '';
    const target = (basePath ? basePath + '/' : '') + sub;
    if (pn) pn.textContent = `上传文件夹 ${done + fail + 1}/${arr.length}：${f.name}`;
    try {
      await sendFile(f, target, (loaded) => paint(sent + loaded));
      done++;
    } catch (e) {
      if (e.cancelled) break;
      fail++;
    }
    sent += f.size || 0;
    paint(sent);
  }
  currentUploadXhr = null;
  hideUploadCardSoon(card);
  if (bar) bar.style.width = '0%';
  toast(uploadCancelled
    ? `文件夹上传已取消：完成 ${done}${fail ? `，失败 ${fail}` : ''}`
    : `文件夹上传完成：成功 ${done}${fail ? `，失败 ${fail}` : ''}`);
  loadList(basePath);
}
// 拖拽目录的入口：walkEntry 展开结果直接进同一管线
function uploadDropped(items) {
  uploadSequence(items);
}

/* ---------------- 媒体预览（浏览器端渲染） ----------------
   图片/视频/音频直接用 <img>/<video>/<audio> 指向下载接口，服务端仅透传文件流，
   不做任何服务端渲染/转码；视频音频支持拖动（后端 Range） */
function extKindOf(name) {
  const ext = fileExt(name);
  if (IMG_EXT.includes(ext)) return 'img';
  if (VID_EXT.includes(ext)) return 'vid';
  if (AUD_EXT.includes(ext)) return 'aud';
  if (TXT_EXT.includes(ext)) return 'txt';
  return '';
}
// 文本预览扩展名：源码/配置/日志等纯文本，浏览器端按文本渲染（截断上限见 TXT_PREVIEW_MAX）
const TXT_EXT = ['TXT','MD','LOG','JSON','CSV','XML','YML','YAML','INI','CONF','CFG','TOML',
  'SH','BASH','PY','JS','TS','CSS','HTML','HTM','GO','C','CPP','H','JAVA','SQL','BAT','PS1','ENV','SERVICE'];
const TXT_PREVIEW_MAX = 2 * 1024 * 1024; // 超过 2MB 只取前 2MB，避免大日志撑爆浏览器
// 文本预览的并发防护：openPreview 可被连续调用（切文件、关了再开），
// 旧实现既不取消上一次的分块读取也没有序号，被丢弃的 reader 会继续拉满 2MB，
// 最后把 A 文件的内容写进已经换成 B 的预览面板
let previewSeq = 0;
let previewAbort = null;

function abortPreviewFetch() {
  previewSeq++;
  if (previewAbort) {
    try { previewAbort.abort(); } catch (e) {}
    previewAbort = null;
  }
}

async function openPreview(rel, name, size) {
  const kind = extKindOf(name);
  const img = $('#preview-img'), vid = $('#preview-video'), aud = $('#preview-audio'), txt = $('#preview-text');
  const m = $('#preview-modal');
  if (!kind || !img || !vid || !aud || !txt || !m) return;
  const url = BASE + '/api/download?path=' + encodeURIComponent(rel);
  [img, vid, aud, txt].forEach(el => el.classList.add('hidden'));
  if (kind === 'img') { img.src = url; img.classList.remove('hidden'); }
  else if (kind === 'vid') { vid.src = url; vid.classList.remove('hidden'); }
  else if (kind === 'aud') { aud.src = url; aud.classList.remove('hidden'); }
  else {
    // 文本文件：Range 请求只取前 2MB 并流式拼接，浏览器端解码渲染。
    // 不能用 arrayBuffer() 一口读完——大"文本"（日志/CSV）会把整个文件灌进内存
    txt.classList.remove('hidden');
    txt.textContent = '加载中…';
    abortPreviewFetch();
    const mySeq = previewSeq;
    const ac = new AbortController();
    previewAbort = ac;
    const stale = () => mySeq !== previewSeq;
    try {
      const resp = await fetch(url, { headers: { Range: 'bytes=0-' + (TXT_PREVIEW_MAX - 1) }, signal: ac.signal });
      if (!resp.ok && resp.status !== 206) throw new Error('读取失败 ' + resp.status);
      // 206 = 服务端确认只回前 2MB；200 = 拿到了整个文件，总长看 Content-Length
      let total = 0;
      if (resp.status === 206) {
        const m = /\/(\d+)$/.exec(resp.headers.get('content-range') || '');
        total = m ? parseInt(m[1], 10) : 0;
      } else {
        total = parseInt(resp.headers.get('content-length') || '0', 10);
      }
      const reader = resp.body.getReader();
      const chunks = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        got += value.length;
        if (got >= TXT_PREVIEW_MAX) { try { reader.cancel(); } catch (e) {} break; }
      }
      const buf = new Uint8Array(got);
      let off = 0;
      for (const c of chunks) { buf.set(c, off); off += c.length; }
      let text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
      const truncated = total > got || (total === 0 && got >= TXT_PREVIEW_MAX);
      if (truncated) {
        text += `\n\n…（文件过大，仅显示前 ${fmtSize(got)}${total ? `，共 ${fmtSize(total)}` : ''}）`;
      }
      if (!stale()) txt.textContent = text;
    } catch (e) {
      if (stale()) return;
      txt.textContent = '文本预览失败：' + e.message;
    }
  }
  const t = $('#preview-name'); if (t) t.textContent = name;
  const info = $('#preview-info'); if (info) info.textContent = size != null ? fmtSize(size) : '';
  const dl = $('#preview-dl'); if (dl) dl.href = url;
  m.classList.remove('hidden');
}
function closePreview() {
  abortPreviewFetch();
  const m = $('#preview-modal');
  if (!m || m.classList.contains('hidden')) return;
  m.classList.add('hidden');
  const img = $('#preview-img'), vid = $('#preview-video'), aud = $('#preview-audio'), txt = $('#preview-text');
  // 停止播放并释放媒体资源
  [vid, aud].forEach(el => {
    if (!el) return;
    try { el.pause(); } catch (e) {}
    el.removeAttribute('src');
    try { el.load(); } catch (e) {}
  });
  if (img) img.removeAttribute('src');
  if (txt) txt.textContent = '';
}
document.addEventListener('click', (e) => {
  const closer = e.target.closest ? e.target.closest('[data-close]') : null;
  if (closer && closer.closest('.modal') && closer.closest('.modal').id === 'preview-modal') closePreview();
  else if (e.target.classList && e.target.classList.contains('modal') && e.target.id === 'preview-modal') closePreview();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePreview(); });

/* ---------------- 磁盘卡片收起（已改为顶栏常驻组件，保留空绑定防旧缓存报错） ---------------- */

/* ---------------- 分享 ---------------- */
let shareTarget = null;
const segState = { expire: 86400, count: 0, scheme: 'auto' };

$$('#seg-expire .seg-item').forEach(b => b.addEventListener('click', () => {
  $$('#seg-expire .seg-item').forEach(x => x.classList.remove('active'));
  b.classList.add('active'); segState.expire = Number(b.dataset.sec);
  // 点了预设档位就退出「自定义」模式：否则勾选状态下自定义输入会静默覆盖
  // 刚点选的档位（提交逻辑优先读自定义值），用户以为选了 7 天实际还是旧日期
  const tg = $('#expire-custom-toggle');
  if (tg) { tg.checked = false; }
  const ec = $('#expire-custom');
  if (ec) { ec.disabled = true; ec.value = ''; }
}));
$$('#seg-count .seg-item').forEach(b => b.addEventListener('click', () => {
  $$('#seg-count .seg-item').forEach(x => x.classList.remove('active'));
  b.classList.add('active'); segState.count = Number(b.dataset.count);
  const cc = $('#count-custom'); if (cc) cc.value = '';
}));
$$('#seg-scheme .seg-item').forEach(b => b.addEventListener('click', () => {
  $$('#seg-scheme .seg-item').forEach(x => x.classList.remove('active'));
  b.classList.add('active'); segState.scheme = b.dataset.scheme;
}));
$$('#seg-mode .seg-item').forEach(b => b.addEventListener('click', () => {
  $$('#seg-mode .seg-item').forEach(x => x.classList.remove('active'));
  b.classList.add('active');
}));
on('#expire-custom-toggle', 'change', (e) => {
  const c = $('#expire-custom');
  if (c) { c.disabled = !e.target.checked; if (c.disabled) c.value = ''; }
  if (e.target.checked) {
    // 进入自定义模式时取消预设档位的高亮，视觉上二选一
    $$('#seg-expire .seg-item').forEach(x => x.classList.remove('active'));
  } else {
    const chip = $('#seg-expire .seg-item.active') || $$('#seg-expire .seg-item')[2];
    if (chip) {
      chip.classList.add('active');
      // 高亮谁就必须让提交值同步跟上：此前只改视觉，之前选过「永久」(data-sec=0)
      // 的人取消勾选后看到的是「1 天」，而 POST 仍发 expireSeconds: 0 ——
      // 与上面「点预设档位要退出自定义模式」是同一类 UI/状态脱节
      segState.expire = Number(chip.dataset.sec);
    }
  }
});
// 访问密码开关：默认收起，开关打开才可输入，减少无密码分享时的视觉噪音
on('#pw-toggle', 'change', (e) => {
  const inp = $('#share-password');
  if (inp) { inp.disabled = !e.target.checked; if (inp.disabled) inp.value = ''; }
});

function openShare(rel, name, size) {
  shareTarget = { path: rel, name, size, created: null };
  $('#share-filename').textContent = name;
  $('#share-filesize').textContent = size == null ? '—' : fmtSize(size);
  // 「作为静态网页发布」只对文件夹有意义：列表里目录传的 size 就是 null
  const siteTg = $('#share-site');
  if (siteTg) siteTg.checked = false;
  const siteGrp = $('#share-site-group');
  if (siteGrp) siteGrp.classList.toggle('hidden', size != null);
  $('#share-result').classList.add('hidden');
  $('#host-override').value = '';
  const aliasInp = $('#share-alias');
  if (aliasInp) aliasInp.value = '';
  const hlTg = $('#share-hotlink');
  if (hlTg) hlTg.checked = false;
  const pwInp = $('#share-password');
  if (pwInp) { pwInp.value = ''; pwInp.disabled = true; }
  const pwTg = $('#pw-toggle');
  if (pwTg) pwTg.checked = false;
  // 档位与自定义输入全部复位到默认（1 天 / 不限 / 直链 / 自动协议）：
  // 旧版不清 #count-custom 与自定义到期开关，给 A 设过「3 次」后为 B
  // 生成分享，界面显示「不限」实际还是 3 次
  segState.expire = 86400; segState.count = 0; segState.scheme = 'auto';
  $$('#seg-expire .seg-item').forEach(x => x.classList.toggle('active', x.dataset.sec === '86400'));
  $$('#seg-count .seg-item').forEach(x => x.classList.toggle('active', x.dataset.count === '0'));
  $$('#seg-scheme .seg-item').forEach(x => x.classList.toggle('active', x.dataset.scheme === 'auto'));
  $$('#seg-mode .seg-item').forEach(x => x.classList.toggle('active', x.dataset.mode === 'direct'));
  const cc = $('#count-custom');
  if (cc) cc.value = '';
  const tg = $('#expire-custom-toggle');
  if (tg) tg.checked = false;
  const ec = $('#expire-custom');
  if (ec) { ec.disabled = true; ec.value = ''; }
  const genBtn = $('#btn-gen');
  if (genBtn) genBtn.textContent = '生成链接';
  $('#share-modal').classList.remove('hidden');
}
// buildUrl 别名优先：设置了 alias 的分享用 /s/<alias>（token 链接同样有效）
function buildUrl(token, schemeMode, hostOverride, alias) {
  const curScheme = location.protocol.replace(':', '');
  // 旧记录 scheme 为空串：拼出来是 "://host/..." 坏链接，回退当前协议
  const scheme = !schemeMode || schemeMode === 'auto' ? curScheme : schemeMode;
  const host = (hostOverride || '').trim() || location.host;
  return `${scheme}://${host}${BASE}/s/${alias || token}`;
}
on('#btn-gen', 'click', async () => {
  if (!shareTarget) return;
  // 同一文件重复点「生成链接」：先撤销上一次生成的链接再建新的，
  // 否则每次点击都会留下一条有效分享记录，失效入口越积越多
  if (shareTarget.created) {
    const again = await askConfirm('重新生成', '该文件本次已生成过链接，将撤销旧链接并按当前设置生成新链接，继续？');
    if (!again) return;
    try { await api(BASE + '/api/share?token=' + encodeURIComponent(shareTarget.created), { method: 'DELETE' }); } catch (e) {}
    shareTarget.created = null;
  }
  let expireSeconds = segState.expire;
  const customToggle = $('#expire-custom-toggle');
  if (customToggle && customToggle.checked) {
    const v = $('#expire-custom').value;
    if (!v) return toast('请选择到期时间');
    const t = new Date(v).getTime();
    if (!(t > Date.now())) return toast('到期时间必须晚于当前');
    expireSeconds = Math.round((t - Date.now()) / 1000);
  }
  const customCount = $('#count-custom').value.trim();
  const maxDownloads = customCount !== '' ? Math.max(0, parseInt(customCount, 10) || 0) : segState.count;
  const modeBtn = $('#seg-mode .seg-item.active');
  const pwInp = $('#share-password');
  const aliasInp = $('#share-alias'), hlTg = $('#share-hotlink');
  const siteTg = $('#share-site');
  try {
    const r = await api(BASE + '/api/share', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: shareTarget.path, expireSeconds, maxDownloads,
        scheme: segState.scheme, host: $('#host-override').value.trim(),
        password: pwInp && !pwInp.disabled ? pwInp.value.trim() : '',
        mode: (modeBtn && modeBtn.dataset.mode) || 'direct',
        // 只有分享目标是文件夹时才带上 site（后端也会拒绝文件分享开站点）
        site: shareTarget.size == null && siteTg ? siteTg.checked : false,
        alias: aliasInp ? aliasInp.value.trim() : '',
        hotlink: hlTg ? hlTg.checked : false
      })
    });
    if (!r) return;
    shareTarget.created = r.share.token;
    const url = buildUrl(r.share.token, segState.scheme, $('#host-override').value.trim(), r.share.alias);
    $('#share-url').value = url;
    // 二维码：纯前端生成，扫码即可访问分享链接。
    // 绘制前先清画布：超容量抛错时弹窗里不能残留上一个文件的二维码
    // （曾出现码是旧的、链接文本是新的，扫码下到别的文件）
    const qr = $('#share-qr');
    if (qr) {
      const qctx = qr.getContext && qr.getContext('2d');
      const clearQr = () => { if (qctx) qctx.clearRect(0, 0, qr.width, qr.height); };
      clearQr();
      try { if (window.FHQR) FHQR.draw(qr, url, 3); }
      catch (e) {
        clearQr();
        if (qctx) {
          qctx.font = '12px sans-serif';
          qctx.fillStyle = '#98a1b3';
          qctx.textAlign = 'center';
          qctx.fillText('二维码生成失败（链接过长）', qr.width / 2, qr.height / 2);
        }
      }
    }
    const leftTag = r.share.expiresAt
      ? `<span class="tag orange">${fmtLeft(r.share.expiresAt)}</span>`
      : `<span class="tag green">永久有效</span>`;
    const cntTag = r.share.maxDownloads > 0
      ? `<span class="tag">最多 ${r.share.maxDownloads} 次下载</span>`
      : `<span class="tag green">不限次数</span>`;
    const pwTag = r.share.hasPw ? `<span class="tag orange">🔒 密码保护</span>` : '';
    const modeTag = (r.share.mode === 'page') ? `<span class="tag">确认页模式</span>` : `<span class="tag green">直链模式</span>`;
    const aliasTag = r.share.alias ? `<span class="tag purple">别名 /s/${esc(r.share.alias)}</span>` : '';
    const hlTag = r.share.hotlink ? `<span class="tag">防盗链已开启</span>` : '';
    $('#share-meta').innerHTML = leftTag + cntTag + pwTag + modeTag + aliasTag + hlTag +
      `<span class="tag">${esc(url.split('://')[0].toUpperCase())} 协议</span>` +
      `<br>到期时间：${r.share.expiresAt ? fmtTime(r.share.expiresAt) : '永久有效'}` +
      (r.share.hasPw ? `<br>提示：链接本身不含密码，请把密码单独告知对方` : '');
    const result = $('#share-result');
    result.classList.remove('hidden');
    // 结果区已置顶，正常无需滚动；小屏/缩放场景兜底滚动定位一次
    try { result.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) {}
    result.classList.remove('result-flash');
    void result.offsetWidth; // 重启动画
    result.classList.add('result-flash');
    $('#btn-gen').textContent = '重新生成';
    await refreshShares();
  } catch (e) { toast(e.message); }
});
on('#btn-copy', 'click', async () => {
  const ok = await copyText($('#share-url').value);
  toast(ok ? '链接已复制' : '复制失败，请手动复制');
});

/* ---------------- 最近 30 天下载统计图（canvas 客户端绘制） ---------------- */
let statsDays = null;
async function loadStats() {
  const cv = $('#stats-chart');
  const stateLabel = $('#stats-state');
  const legend = $('#stats-legend');
  const summary = $('#stats-summary');
  try {
    const d = await api(BASE + '/api/stats');
    if (!d) return;
    statsDays = d.days || [];
    const totals = statsDays.reduce((a, x) => ({ dl: a.dl + (x.downloads || 0), fail: a.fail + (x.fails || 0), pv: a.pv + (x.previews || 0) }), { dl: 0, fail: 0, pv: 0 });
    const hasActivity = totals.dl + totals.pv + totals.fail > 0;
    summary.textContent = hasActivity ? `下载 ${totals.dl} · 预览 ${totals.pv} · 失败 ${totals.fail}` : '';
    stateLabel.textContent = '最近 30 天还没有分享访问记录';
    stateLabel.classList.toggle('hidden', hasActivity);
    cv.classList.toggle('hidden', !hasActivity);
    legend.classList.toggle('hidden', !hasActivity);
    if (hasActivity) drawStatsChart();
  } catch (e) {
    statsDays = null;
    summary.textContent = '';
    stateLabel.textContent = '暂时无法读取访问统计';
    stateLabel.classList.remove('hidden');
    cv.classList.add('hidden');
    legend.classList.add('hidden');
  }
}
function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888';
}
function drawStatsChart() {
  const cv = $('#stats-chart');
  if (!cv || !statsDays || curView !== 'shares' || cv.classList.contains('hidden')) return;
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth;
  const H = cv.clientHeight;
  if (!W || !H) return;
  cv.width = W * dpr; cv.height = H * dpr;
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const padL = 16, padR = 16, padT = 18, padB = 24;
  const n = statsDays.length || 1;
  const slot = (W - padL - padR) / n;
  const barW = Math.max(2, Math.min(18, slot * .55));
  const innerH = H - padT - padB;
  const series = [['downloads', cssVar('--primary')], ['previews', cssVar('--purple')], ['fails', cssVar('--red')]];
  const maxV = Math.max(1, ...statsDays.map(d => series.reduce((total, [key]) => total + (d[key] || 0), 0)));
  const cDim = cssVar('--t3'), cLine = cssVar('--line');
  ctx.strokeStyle = cLine; ctx.lineWidth = 1;
  [0, .5, 1].forEach(f => {
    const y = Math.round(padT + innerH * (1 - f)) + .5;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
  });
  statsDays.forEach((d, i) => {
    const cx = padL + slot * i + slot / 2;
    let y = padT + innerH;
    for (const [key, color] of series) {
      const h = (d[key] || 0) / maxV * innerH;
      y -= h;
      ctx.fillStyle = color;
      ctx.fillRect(cx - barW / 2, y, barW, h);
    }
    if ((i % 5 === 0 && n - i > 4) || i === n - 1) {
      ctx.fillStyle = cDim;
      ctx.font = '10px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(d.date, cx, H - 8);
    }
  });
}
window.addEventListener('resize', () => { if (statsDays) drawStatsChart(); });

/* ---------------- 分享管理（右侧视图） ---------------- */
let allShares = [];
async function loadShares() {
  const box = $('#mgr-list');
  if (!box) return;
  box.innerHTML = '<div class="mgr-empty">加载中…</div>';
  let d;
  try { d = await api(BASE + '/api/shares'); } catch (e) { box.innerHTML = `<div class="mgr-empty">${esc(e.message)}</div>`; return; }
  if (!d) return;
  allShares = d.shares || [];
  renderShares();
}
// 统一状态标签组件：与文件列表「分享状态」列同一套颜色（失效红 / 倒计时蓝 / 永久绿）
function fmtShortLeft(ts) {
  const s = Math.floor((ts - Date.now()) / 1000);
  if (s <= 0) return '已过期';
  if (s < 60) return s + '秒';
  if (s < 3600) return Math.floor(s / 60) + '分';
  if (s < 86400) return Math.floor(s / 3600) + '时';
  return Math.floor(s / 86400) + '天';
}
function shareStatusTag(s) {
  if (!s.alive) return '<span class="tag red">已失效</span>';
  if (!s.expiresAt) return '<span class="tag green">永久有效</span>';
  // 行内空间有限，倒计时用短格式，完整文案悬停可见
  return `<span class="tag blue" title="有效期至 ${fmtTime(s.expiresAt)}（${fmtLeft(s.expiresAt)}）">${fmtShortLeft(s.expiresAt)}后过期</span>`;
}
function shareModeTag(s) {
  // 直链是默认访问方式，行内不占标签位；只有确认页模式才显示
  return s.mode === 'page' ? '<span class="tag purple">确认页</span>' : '';
}
// 密码标签：新版记录显示明文，点击复制；旧记录（升级前创建）未存明文则只显示标记
function sharePwTag(s) {
  if (!s.hasPw) return '';
  return s.password
    ? `<span class="tag orange tag-link" data-copy-pw="${esc(s.password)}" title="点击复制密码">🔒 ${esc(s.password)}</span>`
    : '<span class="tag orange" title="旧记录未存明文密码，可在「编辑」中重设">🔒 密码</span>';
}
function filteredShares() {
  const f = ($('#share-filter') || {}).value || 'all';
  return allShares.filter(s => {
    if (f === 'alive') return s.alive;
    if (f === 'expired') return !s.alive;
    if (f === 'pw') return s.hasPw;
    if (f === 'direct') return s.mode !== 'page';
    return true;
  });
}
function updateShareBatchUI() {
  const boxes = $$('#mgr-list .share-check');
  const sel = boxes.filter(c => c.checked);
  const btn = $('#share-batch-revoke');
  btn.disabled = sel.length === 0;
  btn.classList.toggle('hidden', btn.disabled);
  const cnt = $('#share-count');
  cnt.textContent = boxes.length === allShares.length ? `共 ${allShares.length} 条分享` : `显示 ${boxes.length} / ${allShares.length} 条`;
  const all = $('#share-check-all');
  if (all) {
    all.disabled = boxes.length === 0;
    all.checked = boxes.length > 0 && sel.length === boxes.length;
    all.indeterminate = sel.length > 0 && sel.length < boxes.length;
  }
}
function renderShares() {
  const box = $('#mgr-list');
  if (!box) return;
  box.innerHTML = '';
  if (!allShares.length) {
    const empty = document.createElement('div');
    empty.className = 'mgr-empty share-empty';
    empty.innerHTML = '<h2>还没有分享链接</h2><p>勾选要分享的文件，然后选择「创建分享」。</p>';
    empty.append(mkAction('前往文件列表', 'btn-soft', () => switchView('files')));
    box.append(empty);
    updateShareBatchUI();
    return;
  }
  const list = filteredShares();
  if (!list.length) {
    box.innerHTML = '<div class="mgr-empty">当前筛选条件下没有分享记录</div>';
    updateShareBatchUI();
    return;
  }
  list.forEach(s => {
    const url = buildUrl(s.token, s.scheme === 'auto' ? 'auto' : s.scheme, s.host, s.alias);
    const el = document.createElement('div');
    el.className = 'mgr-item';
    el.dataset.token = s.token;
    const cnt = s.maxDownloads > 0
      ? `<span class="tag">${s.downloads}/${s.maxDownloads} 次</span>`
      : `<span class="tag green">已下 ${s.downloads} 次 · 不限</span>`;
    const hlTag = s.hotlink ? `<span class="tag">防盗链</span>` : '';
    // 文件夹分享用目录图标：此前一律是文件图标，列表里分不出哪些是整目录分享
    const fiCls = s.isDir ? 'fi dir' : 'fi';
    el.innerHTML = `
      <input type="checkbox" class="row-check share-check" data-token="${esc(s.token)}" title="选择此分享">
      <div class="${fiCls}">${s.isDir ? svgDir : svgFile}</div>
      <div class="mgr-main">
        <div class="mgr-line">
          <span class="mgr-name" title="${esc(s.name)}">${esc(s.name)}</span>
          ${shareStatusTag(s)}${cnt}${sharePwTag(s)}${shareModeTag(s)}${hlTag}
        </div>
        <div class="mgr-line mgr-sub">
          <code class="share-url" title="点击复制完整链接&#10;${esc(url)}">${esc(url)}</code>
          <span class="mgr-aside">${fmtSize(s.size)} · ${fmtTime(s.createdAt)}</span>
        </div>
      </div>`;
    // 点击条目主体直接展开编辑（按钮/链接/复制除外）。
    // 注意 .share-log 的文本不在 a/button/input 选择器内，若不整体排除，
    // 点日志里的文字会把编辑面板展开
    el.querySelector('.mgr-main').addEventListener('click', (e) => {
      if (e.target.closest('a, button, input, select, [data-copy-pw], .share-url, .share-log')) return;
      toggleShareEdit(s, el);
    });
    // URL 单行截断显示，点击复制完整链接
    el.querySelector('.share-url').addEventListener('click', async (e) => {
      e.stopPropagation();
      toast(await copyText(url) ? '链接已复制' : '复制失败，请手动复制');
    });
    // 密码标签点击复制：data-copy-pw 属性此前只被 closest 排除逻辑引用，
    // 从未绑定实际复制事件，点击无任何反应
    el.querySelectorAll('[data-copy-pw]').forEach(tag => {
      tag.addEventListener('click', async (e) => {
        e.stopPropagation();
        toast(await copyText(tag.dataset.copyPw) ? '密码已复制' : '复制失败，请手动复制');
      });
    });
    // 操作收进一行 28px 图标按钮（悬停见文字说明），替代原先 5 个竖排文字按钮
    const right = document.createElement('div');
    right.className = 'row-acts';
    right.appendChild(mkIconBtn(icoCopy, '复制链接', '', async () => {
      toast(await copyText(url) ? '链接已复制' : '复制失败');
    }));
    right.appendChild(mkIconBtn(icoOpen, '打开链接', '', () => {
      window.open(url, '_blank', 'noopener');
    }));
    right.appendChild(mkIconBtn(icoEdit, '编辑分享', '', () => toggleShareEdit(s, el)));
    right.appendChild(mkIconBtn(icoLog, '访问日志', '', () => toggleShareLog(s.token, s.name, el)));
    right.appendChild(mkIconBtn(icoTrash, '撤销分享', 'ico-danger', async () => {
      if (!(await askConfirm('撤销分享', '撤销该分享链接？撤销后链接立即失效。'))) return;
      // 失败要提示：此前没有 try/catch，接口报错时是一个未捕获的 rejection，
      // 而「已撤销」照样弹出来
      try {
        await api(BASE + '/api/share?token=' + encodeURIComponent(s.token), { method: 'DELETE' });
        toast('已撤销');
      } catch (e) { toast(e.message); }
      refreshShares(); loadShares(); loadList(state.curPath);
    }));
    el.appendChild(right);
    // 编辑 / 日志面板与按钮组平级，是条目的直接子元素，各占条目的一整行。
    // 此前放在 .mgr-main 里面，被挤在「勾选框 + 图标」右侧那一小列，
    // 320px 屏幕上内容区只剩 130px，每一项都得折成两三行
    const editPane = document.createElement('div');
    editPane.className = 'share-edit hidden';
    el.appendChild(editPane);
    const logPane = document.createElement('div');
    logPane.className = 'share-log hidden';
    el.appendChild(logPane);
    box.appendChild(el);
  });
  updateShareBatchUI();
}

/* ---------------- 快速编辑分享（条目内展开，免删除重建） ---------------- */
// 「下载次数」的预设档位，与创建弹窗的 #seg-count 一致；其它数值走「自定义…」
const COUNT_PRESETS = [0, 1, 5, 20];
// 某条分享当前已下载的次数：现取一次列表，取不到时退回页面上的旧值
async function currentDownloads(token, fallback) {
  try {
    const d = await api(BASE + '/api/shares');
    const s = d && (d.shares || []).find(x => x.token === token);
    return s ? s.downloads : fallback;
  } catch (e) { return fallback; }
}
function toggleShareEdit(s, itemEl) {
  const pane = itemEl.querySelector('.share-edit');
  if (!pane) return;
  if (!pane.classList.contains('hidden')) { pane.classList.add('hidden'); pane.innerHTML = ''; return; }
  const log = itemEl.querySelector('.share-log');
  if (log) { log.classList.add('hidden'); log.innerHTML = ''; }
  const p2 = (n) => String(n).padStart(2, '0');
  const d = s.expiresAt ? new Date(s.expiresAt) : null;
  const dtLocal = d ? `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}` : '';
  // 下载次数：预设档位之外（含创建时填的自定义值）归到「自定义…」，输入框回显真实数值
  const countPreset = COUNT_PRESETS.includes(s.maxDownloads);
  // 未存明文的旧记录（升级前创建 / 主密钥丢失）：密码输入框只能是空的，
  // 这时「留空」的含义必须是「保持不变」，而不是「清除」
  const pwKeepIfEmpty = s.hasPw && !s.password;
  pane.innerHTML = `
    <div class="edit-row"><span class="edit-label">有效期</span>
      <select class="input-sm" id="se-expire-${s.token}">
        <option value="3600">1 小时</option>
        <option value="21600">6 小时</option>
        <option value="86400">1 天</option>
        <option value="604800">7 天</option>
        <option value="2592000">30 天</option>
        <option value="forever"${s.expiresAt ? '' : ' selected'}>永久</option>
        <option value="custom"${s.expiresAt ? ' selected' : ''}>自定义…</option>
      </select>
      <input type="datetime-local" class="input-sm${s.expiresAt ? '' : ' hidden'}" id="se-expire-custom-${s.token}" value="${dtLocal}">
    </div>
    <div class="edit-row"><span class="edit-label">下载次数</span>
      <select class="input-sm" id="se-count-${s.token}">
        <option value="1">1 次</option>
        <option value="5">5 次</option>
        <option value="20">20 次</option>
        <option value="0"${s.maxDownloads === 0 ? ' selected' : ''}>不限次</option>
        <option value="custom"${countPreset ? '' : ' selected'}>自定义…</option>
      </select>
      <input type="number" class="input-sm num${countPreset ? ' hidden' : ''}" id="se-count-custom-${s.token}" min="0" step="1" inputmode="numeric" value="${s.maxDownloads}">
      <span class="edit-hint">已下载 ${s.downloads} 次</span>
    </div>
    <div class="edit-row"><span class="edit-label">访问密码</span>
      <input type="text" class="input-sm" id="se-pw-${s.token}" value="${esc(s.password || '')}" placeholder="${pwKeepIfEmpty ? '留空 = 保持不变（旧记录未存明文）' : '留空 = 清除密码保护'}">
    </div>
    <div class="edit-row"><span class="edit-label">链接别名</span>
      <input type="text" class="input-sm" id="se-alias-${s.token}" value="${esc(s.alias || '')}" placeholder="留空 = 不用别名（中英文/数字/-/_）">
    </div>
    <div class="edit-row"><span class="edit-label">防盗链</span>
      <label class="switch"><input type="checkbox" id="se-hl-${s.token}"${s.hotlink ? ' checked' : ''}><span>拒绝其他网站的页面引用</span></label>
    </div>
    ${s.isDir ? `<div class="edit-row"><span class="edit-label">静态网页</span>
      <label class="switch"><input type="checkbox" id="se-site-${s.token}"${s.site ? ' checked' : ''}><span>作为静态网页发布（浏览不计次）</span></label>
    </div>` : ''}
    <div class="edit-row"><span class="edit-label">访问方式</span>
      <span class="seg" id="se-mode-${s.token}">
        <button type="button" class="seg-item${s.mode !== 'page' ? ' active' : ''}" data-mode="direct">直链下载</button>
        <button type="button" class="seg-item${s.mode === 'page' ? ' active' : ''}" data-mode="page">确认页</button>
      </span>
    </div>
    <div class="edit-actions">
      <button type="button" class="btn btn-primary mini" id="se-save-${s.token}">保存修改</button>
      <button type="button" class="btn btn-soft mini" id="se-cancel-${s.token}">取消</button>
    </div>`;
  pane.classList.remove('hidden');
  const sel = pane.querySelector(`#se-expire-${s.token}`);
  const custom = pane.querySelector(`#se-expire-custom-${s.token}`);
  sel.addEventListener('change', () => custom.classList.toggle('hidden', sel.value !== 'custom'));
  const cntSel = pane.querySelector(`#se-count-${s.token}`);
  const cntCustom = pane.querySelector(`#se-count-custom-${s.token}`);
  cntSel.addEventListener('change', () => cntCustom.classList.toggle('hidden', cntSel.value !== 'custom'));
  pane.querySelectorAll(`#se-mode-${s.token} .seg-item`).forEach(b => b.addEventListener('click', () => {
    pane.querySelectorAll(`#se-mode-${s.token} .seg-item`).forEach(x => x.classList.remove('active'));
    b.classList.add('active');
  }));
  pane.querySelector(`#se-cancel-${s.token}`).addEventListener('click', () => { pane.classList.add('hidden'); pane.innerHTML = ''; });
  pane.querySelector(`#se-save-${s.token}`).addEventListener('click', async () => {
    let expiresAt = 0;
    if (sel.value === 'custom') {
      const t = new Date(custom.value).getTime();
      if (!(t > Date.now())) return toast('到期时间必须晚于当前');
      expiresAt = t;
    } else if (sel.value !== 'forever') {
      expiresAt = Date.now() + Number(sel.value) * 1000;
    }
    const modeBtn = pane.querySelector(`#se-mode-${s.token} .seg-item.active`);
    const aliasVal = (pane.querySelector(`#se-alias-${s.token}`).value || '').trim();
    if (aliasVal) {
      // 前端先做与后端一致的校验（中英文/数字/中划线/下划线，1~40 字符），省一次必然失败的往返
      if (!/^[\w\u4e00-\u9fa5-]{1,40}$/.test(aliasVal)) {
        return toast('别名不合法：仅限中英文、数字、中划线、下划线，1~40 字符');
      }
    }
    // 下载次数上限：没改就不提交（null = 不修改）。上限是「累计」口径，
    // 调到不大于已下载次数，链接保存后立即失效 —— 先跟用户确认
    let maxDownloads = null;
    if (cntSel) {
      if (cntSel.value === 'custom') {
        const raw = cntCustom.value.trim();
        // Number('') 是 0：空输入不能被当成「不限次」悄悄提交上去
        if (!/^\d+$/.test(raw)) return toast('下载次数需为不小于 0 的整数');
        maxDownloads = Number(raw);
      } else {
        maxDownloads = Number(cntSel.value);
      }
      if (maxDownloads === s.maxDownloads) maxDownloads = null;
      else if (maxDownloads > 0) {
        // 已下载次数以服务端当前数字为准：本页的数据是打开列表时的快照，期间访客可能
        // 已经下载过，按旧数字判断会漏掉这次确认，链接被悄悄改成立即失效
        const done = await currentDownloads(s.token, s.downloads);
        const hint = pane.querySelector('.edit-hint');
        if (hint) hint.textContent = `已下载 ${done} 次`;
        if (maxDownloads <= done) {
          const go = await askConfirm('链接将失效', `新上限（${maxDownloads} 次）不大于已下载的 ${done} 次，保存后该链接立即失效。继续？`);
          if (!go) return;
        }
      }
    }
    // 密码字段没动就不提交（null = 不修改）。此前每次保存都原样提交输入框的值：
    // 对未存明文的旧记录，输入框是空的 —— 哪怕只改一下有效期，点「保存修改」
    // 也会静默清掉这条分享的密码保护
    const pwVal = pane.querySelector(`#se-pw-${s.token}`).value.trim();
    const pwChanged = pwKeepIfEmpty ? pwVal !== '' : pwVal !== (s.password || '');
    try {
      const siteBox = s.isDir ? pane.querySelector(`#se-site-${s.token}`) : null;
      await api(BASE + '/api/share/update', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: s.token, expiresAt,
          maxDownloads,
          password: pwChanged ? pwVal : null,
          mode: (modeBtn && modeBtn.dataset.mode) || 'direct',
          alias: aliasVal,
          hotlink: pane.querySelector(`#se-hl-${s.token}`).checked,
          // null 表示「不修改」：只有文件夹才发这个字段
          site: siteBox ? siteBox.checked : null
        })
      });
      toast('分享已更新');
      pane.classList.add('hidden'); pane.innerHTML = '';
      refreshShares(); loadShares(); loadList(state.curPath);
    } catch (e) { toast(e.message); }
  });
}

// 筛选 / 全选 / 批量撤销
on('#share-filter', 'change', renderShares);
on('#mgr-list', 'change', (e) => {
  if (e.target.classList && e.target.classList.contains('share-check')) updateShareBatchUI();
});
on('#share-check-all', 'change', () => {
  const on_ = $('#share-check-all').checked;
  $$('#mgr-list .share-check').forEach(c => { c.checked = on_; });
  updateShareBatchUI();
});
on('#share-batch-revoke', 'click', async () => {
  const toks = $$('#mgr-list .share-check:checked').map(c => c.dataset.token);
  if (!toks.length) return;
  if (!(await askConfirm('批量撤销', `确定撤销选中的 ${toks.length} 条分享链接？撤销后链接立即失效。`))) return;
  let ok = 0, fail = 0;
  for (const t of toks) {
    try {
      await api(BASE + '/api/share?token=' + encodeURIComponent(t), { method: 'DELETE' });
      ok++;
    } catch (e) { fail++; }
  }
  toast(`已撤销 ${ok} 条分享${fail ? `，失败 ${fail} 条` : ''}`);
  refreshShares(); loadShares(); loadList(state.curPath);
});

/* ---------------- IP 归属地展示（访问日志 / 登录会话） ---------------- */
// 结果前端也缓存一份：同一批日志/会话里的重复 IP、重复展开都不再发请求
const geoCache = {};
async function fetchGeo(ips) {
  const need = [...new Set(ips.filter(ip => ip && !(ip in geoCache)))];
  // 后端单批最多查 30 个 IP：一次全量提交时第 31 个起会被截断，
  // 旧版把没查到的也缓存成空 {}，归属地永远空白。分批请求，每批独立缓存
  for (let i = 0; i < need.length; i += 30) {
    const batch = need.slice(i, i + 30);
    try {
      const d = await api(BASE + '/api/ipgeo?ips=' + encodeURIComponent(batch.join(',')));
      const geos = (d && d.geos) || {};
      batch.forEach(ip => { geoCache[ip] = geos[ip] || {}; });
    } catch (e) { batch.forEach(ip => { geoCache[ip] = {}; }); }
  }
}
// 紧凑摘要：湖北·荆门·钟祥·S311 移动；境内 IP 省略「中国」，境外保留国家；
// 内网 IP 只显示「局域网」。查询失败返回空串，不占版面
function geoShort(g) {
  if (!g || (!g.country && !g.prov && !g.city && !g.district && !g.street && !g.isp)) return '';
  if (g.source === 'local') return '局域网';
  const chain = [];
  if (g.country && !/^中国/.test(g.country)) chain.push(g.country);
  [g.prov, g.city, g.district, g.street].forEach(x => { if (x) chain.push(x); });
  if (!chain.length) return g.isp || '';
  return g.isp ? chain.join('·') + ' ' + g.isp : chain.join('·');
}
function geoChipHTML(g, ip) {
  const short = geoShort(g);
  if (!short) return '';
  const lan = g.source === 'local';
  const full = [g.country, g.prov, g.city, g.district, g.street].filter(Boolean).join(' · ');
  const title = `位置：${lan ? '内网' : (full || '未知')}\n运营商：${g.isp || '未知'}\n数据源：${lan ? '内网' : (g.source || '未知')}\nIP：${ip}`;
  return `<span class="tag geo-tag" title="${esc(title)}">${icoPin}${esc(short)}</span>`;
}
// 把作用域内所有 <span class="geo-slot" data-ip="…"> 占位替换为归属地标签
async function fillGeoSlots(scope) {
  const slots = [...scope.querySelectorAll('.geo-slot[data-ip]')];
  const ips = slots.map(s => s.dataset.ip).filter(Boolean);
  if (!ips.length) return;
  await fetchGeo(ips);
  slots.forEach(s => {
    s.outerHTML = geoChipHTML(geoCache[s.dataset.ip], s.dataset.ip);
  });
}

/* ---------------- 分享访问日志（行内展开） ---------------- */
async function toggleShareLog(token, name, itemEl) {
  const pane = itemEl.querySelector('.share-log');
  if (!pane) return;
  if (!pane.classList.contains('hidden')) { // 再点一次收起
    pane.classList.add('hidden');
    pane.innerHTML = '';
    return;
  }
  pane.classList.remove('hidden');
  pane.innerHTML = '<div class="log-ua">加载中…</div>';
  try {
    const d = await api(BASE + '/api/sharelog?token=' + encodeURIComponent(token));
    if (!d) { pane.classList.add('hidden'); return; }
    if (!d.log.length) {
      pane.innerHTML = '<div class="log-ua">还没有访问记录</div>';
      return;
    }
    const rows = d.log.slice().reverse().map(l => `
      <div class="log-row">
        <div class="log-line">
          <span class="tag ${l.ok ? 'green' : 'red'}">${l.ok ? '✓ 成功' : '✗ 失败'}</span>
          ${l.note ? `<span class="tag red">${esc(l.note)}</span>` : ''}
          <span class="tag tag-ip" title="${esc(l.ip || '')}">${esc(l.ip || '未知 IP')}</span>
          <span class="geo-slot" data-ip="${esc(l.ip || '')}"></span>
          <span class="tag log-time">${fmtTime(l.at)}</span>
        </div>
        ${l.ua ? `<div class="log-ua">${esc(l.ua)}</div>` : ''}
      </div>`).join('');
    pane.innerHTML = `<div class="log-title">访问日志 · ${esc(name)}（${d.log.length} 条）</div>${rows}`;
    fillGeoSlots(pane); // 归属地异步补齐：先渲染日志，命中缓存即可即时显示
  } catch (e) {
    pane.innerHTML = `<div class="log-ua">${esc(e.message)}</div>`;
  }
}

/* ---------------- 输入 / 确认对话框（自定义样式，替代浏览器原生 prompt/confirm） ---------------- */
let askResolve = null;
function askText(title, def, placeholder) {
  return new Promise(resolve => {
    askResolve = resolve;
    $('#ask-title').textContent = title;
    $('#ask-msg').classList.add('hidden');
    const input = $('#ask-input');
    input.classList.remove('hidden');
    input.value = def || '';
    input.placeholder = placeholder || '';
    $('#ask-modal').classList.remove('hidden');
    setTimeout(() => input.focus(), 50);
  });
}
function askConfirm(title, msg) {
  return new Promise(resolve => {
    askResolve = resolve;
    $('#ask-title').textContent = title;
    const m = $('#ask-msg');
    m.textContent = msg;
    m.classList.remove('hidden');
    $('#ask-input').classList.add('hidden');
    $('#ask-modal').classList.remove('hidden');
  });
}
function settleAsk(v) {
  const r = askResolve;
  askResolve = null;
  const m = $('#ask-modal');
  if (m) m.classList.add('hidden');
  if (r) r(v);
}
on('#ask-ok', 'click', () => {
  const input = $('#ask-input');
  settleAsk(input.classList.contains('hidden') ? true : input.value.trim());
});
on('#ask-cancel', 'click', () => settleAsk(null));
on('#ask-input', 'keydown', (e) => { if (e.key === 'Enter') $('#ask-ok').click(); });

/* ---------------- 弹窗关闭（事件委托，动态内容也生效） ---------------- */
document.addEventListener('click', (e) => {
  const closer = e.target.closest ? e.target.closest('[data-close]') : null;
  if (closer) {
    const m = closer.closest('.modal');
    if (m) m.classList.add('hidden');
    return;
  }
  if (e.target.classList && e.target.classList.contains('modal')) {
    e.target.classList.add('hidden');
    if (e.target.id === 'ask-modal') settleAsk(null);
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const ask = $('#ask-modal');
    if (ask && !ask.classList.contains('hidden')) settleAsk(null);
    $$('.modal').forEach(m => m.classList.add('hidden'));
  }
});

/* ---------------- 检查更新（设置视图） ---------------- */
function setStatus(html) {
  const el = $('#update-status');
  if (el) el.innerHTML = html;
}
function archStr(r) { return r.goos + '/' + r.goarch + (r.goarm ? 'v' + r.goarm : ''); }
function displayVersion(v) { return v.trim().replace(/^[vV](?=[0-9])/, ''); }

// loadVersionInfo 拉版本信息并渲染「检查更新」页。
// force=false 走服务端的缓存（进入视图时用），true 才强制回源（「检查更新」按钮）：
// 服务器连不上 GitHub 时，每次切到这个页面都要空等到超时才出内容
async function loadVersionInfo(force) {
  setStatus('正在查询 GitHub 最新版本…');
  const curBox = $('#upd-cur-notes'), newBox = $('#upd-new-notes');
  // 通用：把一个「更新内容」区块渲染到指定容器
  const showNotes = (box, title, notes, empty) => {
    if (!box) return;
    const t = (notes || '').trim();
    if (t) {
      box.innerHTML = `<div class="cl-title">${esc(title)}</div><div class="cl-body">${esc(t)}</div>`;
      box.classList.remove('hidden');
    } else if (empty) {
      box.innerHTML = `<div class="cl-title">${esc(title)}</div><div class="cl-body">${esc(empty)}</div>`;
      box.classList.remove('hidden');
    } else {
      box.classList.add('hidden');
      box.innerHTML = '';
    }
  };
  let r;
  try { r = await api(BASE + '/api/version' + (force ? '?force=1' : '')); } catch (e) {
    setStatus('加载失败：' + esc(e.message));
    if (curBox) curBox.classList.add('hidden');
    if (newBox) newBox.classList.add('hidden');
    return;
  }
  if (!r) return;
  const set = (id, v) => { const el = $(id); if (el) el.textContent = v; };
  set('#upd-version', r.version);
  set('#upd-arch', archStr(r));
  set('#upd-build', r.buildTime || '—');
  set('#upd-asset', r.asset || '—');
  const online = $('#upd-online'), dl = $('#upd-download');
  if (online) online.classList.add('hidden');
  if (dl) dl.classList.add('hidden');
  // 当前版本的更新内容（与 GitHub 是否可达无关，只要查得到就展示）
  showNotes(curBox, `当前版本更新内容 · ${r.version}`, r.currentNotes,
    r.releaseVersion ? 'GitHub 上未找到该版本的发布说明。' : '当前为自构建/容器版本（无发布版本号），无法匹配更新内容。');
  if (!r.checkOk) {
    if (newBox) newBox.classList.add('hidden');
    setStatus(`检查失败：${esc(r.checkError || '未知错误')}（GitHub 不可达时可用「本地上传更新包」）`);
    return;
  }
  if (!r.releaseVersion) {
    // 容器/自构建：版本号不是 vX.Y.Z，任何 Release 都会被误判为更新，且容器里替换二进制没有意义
    if (newBox) newBox.classList.add('hidden');
    setStatus(`<span class="tag">非发布版本</span> 当前 ${esc(r.version)}（最新 Release 为 ${esc(r.latest)}）。容器/自构建版本请通过重新构建镜像更新，已禁用在线更新。`);
    return;
  }
  if (r.hasUpdate) {
    setStatus(`<span class="tag orange">发现新版本 ${esc(r.latest)}</span> 当前 ${esc(r.version)} → 可更新到 ${esc(r.latest)}`);
    showNotes(newBox, `新版本更新内容 · ${r.latest}`, r.notes, '该版本未提供更新说明。');
    if (online) {
      online.textContent = `一键更新到 ${r.latest}`;
      online.classList.remove('hidden');
      online.onclick = () => doUpdate(r.latest);
    }
    if (dl) {
      // releaseUrl 是 GitHub API 的 html_url 原样透传，服务端没有协议白名单；
      // 直接塞进 <a href> 时一个 javascript:/data: 值就会在点击时执行
      // （CSP 的 script-src 管不到 javascript: 导航）
      const target = [r.assetUrl, r.releaseUrl].find(u => typeof u === 'string' && /^https?:\/\//i.test(u));
      if (target) {
        dl.href = target;
        dl.classList.remove('hidden');
      } else {
        dl.classList.add('hidden');
      }
    }
  } else {
    if (newBox) newBox.classList.add('hidden');
    setStatus(`<span class="tag green">已是最新版本</span> ${esc(r.version)} · commit ${esc(r.commit || '—')} · 构建于 ${esc(r.buildTime || '—')}`);
  }
}

// 手动上传更新包：服务器连不上 GitHub 时的本地替代路径
async function uploadBin(file) {
  setStatus(`上传 ${esc(file.name)}（${(file.size / 1048576).toFixed(1)}MB）中…`);
  try {
    const fd = new FormData();
    fd.append('file', file);
    await api(BASE + '/api/selfupdate', { method: 'POST', body: fd });
    pollUpdate(file.name);
  } catch (err) {
    setStatus(`上传失败：${esc(err.message)}`);
  }
}
async function doUpdate(latest) {
  setStatus('提交更新任务…');
  try {
    await api(BASE + '/api/selfupdate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    pollUpdate(latest);
  } catch (err) {
    setStatus(`更新启动失败：${esc(err.message)}`);
  }
}
// 更新相关的两个轮询都必须单实例：旧实现把 setInterval 的句柄留在闭包里、
// 切视图或再次点击「检查更新/一键更新」时不清理，于是叠出多个 1s/2s 轮询，
// 各自往同一块 setStatus 里写（后写者胜），进度条来回跳
let updTimer = 0;
let healthyTimer = 0;
function clearUpdateTimers() {
  clearInterval(updTimer); updTimer = 0;
  clearInterval(healthyTimer); healthyTimer = 0;
}
function pollUpdate(label) {
  clearUpdateTimers();
  let misses = 0;
  updTimer = setInterval(async () => {
    let s;
    try { s = await api(BASE + '/api/selfupdate'); } catch (e) { return; } // 网络抖动继续等
    // api() 在 401/409 时返回 null（会话过期、或有别的任务在跑）：
    // 旧实现直接解引用 s.status，每秒抛一个未捕获的 TypeError 且定时器永不解除
    if (!s) {
      if (++misses > 30) { clearInterval(updTimer); updTimer = 0; setStatus('更新状态已不可查询，请刷新页面'); }
      return;
    }
    misses = 0;
    const stop = () => { clearInterval(updTimer); updTimer = 0; };
    if (s.status === 'error') {
      stop();
      setStatus(`更新失败：${esc(s.message)}`);
    } else if (s.status === 'restarting') {
      stop();
      waitHealthy(null); // 真的会换进程重启：只等它重新应答
    } else if (s.status === 'done') {
      // Windows / 手动路径：服务端明说「二进制已更新，请手动重启服务进程」，
      // 进程其实还跑在旧二进制上。旧实现把它当重启完成去做版本比对
      // （uploadBin 传进来的还是文件名），最后必报「等待服务恢复超时」
      stop();
      setStatus(`<span class="tag orange">二进制已替换</span> ${esc(s.message || '请手动重启服务进程后生效')}`);
      toast('需手动重启服务进程后新版本才生效');
    } else if (s.status === 'idle') {
      stop();
      setStatus(esc(s.message || '已是最新'));
    } else if (s.status === 'downloading' && s.total > 0) {
      // 下载中：进度条 + 取消按钮
      const pct = Math.min(100, Math.round(s.done / s.total * 100));
      setStatus(
        `<div>${esc(s.message)}：${fmtSize(s.done)} / ${fmtSize(s.total)}（${pct}%）</div>` +
        `<div class="bar upd-bar"><div class="bar-inner" style="width:${pct}%"></div></div>` +
        `<button id="upd-cancel" class="btn btn-soft mini">取消更新</button>`
      );
      const c = $('#upd-cancel');
      if (c) c.onclick = async () => {
        c.disabled = true; c.textContent = '取消中…';
        try { await api(BASE + '/api/selfupdate/cancel', { method: 'POST' }); }
        catch (e) { c.disabled = false; c.textContent = '取消更新'; toast(e.message); }
      };
    } else {
      // 查询中 / 总大小未知：文本 + 可取消
      setStatus(
        `<div>更新（${esc(label)}）：${esc(s.message || s.status)}</div>` +
        (s.cancelable ? `<button id="upd-cancel" class="btn btn-soft mini">取消更新</button>` : '')
      );
      const c = $('#upd-cancel');
      if (c) c.onclick = async () => {
        c.disabled = true; c.textContent = '取消中…';
        try { await api(BASE + '/api/selfupdate/cancel', { method: 'POST' }); }
        catch (e) { c.disabled = false; c.textContent = '取消更新'; toast(e.message); }
      };
    }
  }, 1000);
}
function waitHealthy(expected) {
  clearUpdateTimers();
  let n = 0;
  healthyTimer = setInterval(async () => {
    n++;
    try {
      const v = await api(BASE + '/api/version');
      if (!v || !v.version) return; // 会话过期/瞬时错误：继续等，不能拿 null 比版本
      clearInterval(healthyTimer); healthyTimer = 0;
      const current = displayVersion(v.version);
      const ok = !expected || current === displayVersion(expected);
      setStatus(ok
        ? `<span class="tag green">更新成功</span> 已更新到 ${esc(current)}，页面即将刷新`
        : `<span class="tag green">服务已恢复</span> 当前版本 ${esc(current)}`);
      toast(ok ? `已成功更新到 ${current}` : '服务已恢复');
      setTimeout(() => location.reload(), 1500);
    } catch (e) {
      if (n > 60) { // 2 分钟仍不通
        clearInterval(healthyTimer); healthyTimer = 0;
        setStatus('等待服务恢复超时，请检查服务状态');
      }
      if (n % 5 === 0) setStatus(`服务重启中…（${Math.round(n * 2)}s）`);
    }
  }, 2000);
}
on('#upd-check', 'click', () => loadVersionInfo(true));
on('#ver-upload-link', 'click', () => { const up = $('#ver-upload'); if (up) up.click(); });
on('#ver-upload', 'change', function () {
  if (this.files && this.files[0]) { uploadBin(this.files[0]); this.value = ''; }
});

/* ---------------- 定时清理（设置视图，开关可视化 + 可保存配置） ---------------- */
async function enterTidyView() {
  const st = $('#tidy-status');
  if (st) st.textContent = '加载中…';
  try {
    const d = await api(BASE + '/api/tidy');
    if (!d) return;
    const sw = $('#tidy-enabled'), sel = $('#tidy-hours');
    if (sw) sw.checked = d.enabled !== false;
    if (sel) {
      // 当前值不在预设里时补一个选项，保证回显准确
      if (![...sel.options].some(o => o.value == d.graceHours)) {
        const o = document.createElement('option');
        o.value = String(d.graceHours);
        o.textContent = `${d.graceHours} 小时（当前配置）`;
        sel.appendChild(o);
      }
      sel.value = String(d.graceHours);
    }
    // #tidy-grace 这个 id 在 index.html 里不存在（只有 tidy-grace2），空引用
    // 已被 if 挡住，留着只会让人以为页面上还有第二个显示位
    const g2 = $('#tidy-grace2'), p = $('#tidy-pending');
    if (g2) g2.textContent = d.graceHours;
    if (p) p.textContent = d.pending + ' 条';
    if (st) st.textContent = d.pending > 0
      ? `有 ${d.pending} 条分享记录已过期超过保留时长，等待下次自动清理，可点「立即清理」马上处理。`
      : '当前没有待清理的过期记录。';
  } catch (e) {
    if (st) st.textContent = '加载失败：' + esc(e.message);
  }
}
on('#tidy-refresh', 'click', enterTidyView);
on('#tidy-save', 'click', async () => {
  const sw = $('#tidy-enabled'), sel = $('#tidy-hours');
  const hours = sel ? Number(sel.value) : 0;
  if (!hours || hours < 1) return toast('请选择有效的保留时长');
  try {
    const d = await api(BASE + '/api/tidy/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: sw ? sw.checked : true, hours })
    });
    if (!d) return;
    toast(`已保存：自动清理${d.enabled ? '开启' : '关闭'}，保留 ${d.graceHours} 小时`);
    enterTidyView();
  } catch (e) { toast(e.message); }
});
on('#tidy-run', 'click', async () => {
  if (!(await askConfirm('立即清理', '清理所有过期超过保留时长的分享记录？'))) return;
  const st = $('#tidy-status');
  if (st) st.textContent = '清理中…';
  try {
    const d = await api(BASE + '/api/tidy', { method: 'POST' });
    if (!d) return;
    if (st) st.textContent = `已清理 ${d.removed} 条记录，当前剩余待清理 ${d.pending} 条。`;
    toast(d.removed > 0 ? `已清理 ${d.removed} 条过期记录` : '没有需要清理的记录');
  } catch (e) {
    if (st) st.textContent = '清理失败：' + esc(e.message);
  }
});

/* ---------------- 安全与会话（会话列表 / 踢出 / 修改密码） ---------------- */
async function loadSessionsList() {
  const box = $('#sess-list');
  if (!box) return;
  box.innerHTML = '<div class="mgr-empty">加载中…</div>';
  let d;
  try { d = await api(BASE + '/api/sessions'); } catch (e) { box.innerHTML = `<div class="mgr-empty">${esc(e.message)}</div>`; return; }
  if (!d) return;
  if (d.enabled === false) {
    box.innerHTML = '<div class="mgr-empty">服务未启用登录认证，无需会话管理。</div>';
    return;
  }
  const list = d.sessions || [];
  if (!list.length) {
    box.innerHTML = '<div class="mgr-empty">当前没有活跃会话</div>';
    return;
  }
  box.innerHTML = '';
  list.forEach(s => {
    const el = document.createElement('div');
    el.className = 'sess-item';
    el.innerHTML = `
      <div class="sess-main">
        <div class="sess-line"><span class="sess-ip">${s.ip ? esc(s.ip) : 'IP 未记录（1.0.13 之前的旧会话）'}</span>${s.ip ? `<span class="geo-slot" data-ip="${esc(s.ip)}"></span>` : ''}${s.current ? ' <span class="tag blue">当前会话</span>' : ''}</div>
        <div class="sess-meta">登录于 ${fmtTime(s.createdAt)} · 过期于 ${fmtTime(s.expiresAt)}${s.ip ? '' : ' · 退出登录后重新登录即可记录 IP'}</div>
      </div>`;
    const right = document.createElement('div');
    right.className = 'right-col';
    if (!s.current) {
      right.appendChild(mkAction('踢出', 'btn-soft mini btn-danger', async () => {
        if (!(await askConfirm('踢出会话', `确定踢出该会话？该浏览器需要重新登录。`))) return;
        try {
          await api(BASE + '/api/sessions/kick', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: s.id })
          });
          toast('已踢出'); loadSessionsList();
        } catch (e) { toast(e.message); }
      }));
    }
    el.appendChild(right);
    box.appendChild(el);
  });
  fillGeoSlots(box);
}

/* ---------------- UAPIs Key（IP 归属地查询，安全与会话页配置） ---------------- */
async function loadGeoKeyStatus() {
  const st = $('#geo-key-status');
  if (!st) return;
  try {
    const d = await api(BASE + '/api/uapikey');
    const input = $('#geo-key'), save = $('#geo-key-save'), clear = $('#geo-key-clear');
    if (d.fromEnv) {
      // 环境变量优先级最高，页面改了也不生效，直接锁掉避免误解
      input.value = ''; input.disabled = true;
      save.disabled = true; clear.disabled = true;
      st.textContent = d.masked
        ? `当前使用环境变量 UAPI_KEY（${d.masked}），如需修改请改环境变量`
        : '当前使用环境变量 UAPI_KEY（值未知），如需修改请改环境变量';
      return;
    }
    input.disabled = false; save.disabled = false; clear.disabled = false;
    st.textContent = d.masked
      ? `当前已配置：${d.masked}`
      : '未配置，走免注册访客积分（QPS 4、1500 积分/月）';
  } catch (e) { st.textContent = '加载失败：' + e.message; }
}
on('#geo-key-save', 'click', async () => {
  const input = $('#geo-key');
  const v = (input.value || '').trim();
  if (!v) return toast('请先粘贴 Key；如需清空请点「清除」');
  try {
    const d = await api(BASE + '/api/uapikey', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: v })
    });
    if (!d) return;
    input.value = '';
    $('#geo-key-status').textContent = `当前已配置：${d.masked}（已生效）`;
    Object.keys(geoCache).forEach(k => { delete geoCache[k]; }); // 之前查失败的 IP 重新查
    toast('Key 已保存并生效');
  } catch (e) { toast(e.message); }
});
on('#geo-key-clear', 'click', async () => {
  try {
    const d = await api(BASE + '/api/uapikey', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: '' })
    });
    if (!d) return;
    $('#geo-key-status').textContent = '未配置，走免注册访客积分（QPS 4、1500 积分/月）';
    Object.keys(geoCache).forEach(k => { delete geoCache[k]; });
    toast('已清除，改走访客积分');
  } catch (e) { toast(e.message); }
});

on('#pw-save', 'click', async () => {
  const st = $('#pw-status');
  const oldPw = ($('#pw-old') || {}).value || '';
  const newPw = ($('#pw-new') || {}).value || '';
  const newPw2 = ($('#pw-new2') || {}).value || '';
  if (!oldPw) return toast('请输入当前密码');
  if (newPw.length < 6) return toast('新密码至少需要 6 位');
  if (newPw !== newPw2) return toast('两次输入的新密码不一致');
  try {
    await api(BASE + '/api/password', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ oldPass: oldPw, newPass: newPw })
    });
    ['#pw-old', '#pw-new', '#pw-new2'].forEach(id => { const el = $(id); if (el) el.value = ''; });
    if (st) st.textContent = '密码已修改，下次登录请使用新密码；当前登录会话保持有效。';
    toast('密码已修改');
  } catch (e) {
    if (st) st.textContent = '修改失败：' + esc(e.message);
  }
});

/* ---------------- 回收站 ---------------- */
const trashSel = new Set(); // 勾选的回收站条目名
async function loadTrash() {
  const box = $('#trash-list');
  if (!box) return;
  box.innerHTML = '<div class="mgr-empty">加载中…</div>';
  let d;
  try { d = await api(BASE + '/api/trash'); } catch (e) { box.innerHTML = `<div class="mgr-empty">${esc(e.message)}</div>`; return; }
  if (!d) return;
  const days = $('#trash-days'); if (days) days.textContent = d.retentionDays || '—';
  trashSel.clear();
  updateTrashBatchUI();
  if (!d.items || !d.items.length) {
    box.innerHTML = '<div class="mgr-empty">回收站是空的<br>删除的文件会先移到这里，保留期内可随时恢复</div>';
    return;
  }
  box.innerHTML = '';
  d.items.forEach(it => {
    const el = document.createElement('div');
    el.className = 'trash-item';
    el.innerHTML = `
      <input type="checkbox" class="row-check trash-check" data-name="${esc(it.name)}" title="选择此条目">
      <div class="fi ${it.isDir ? 'dir' : ''}">${it.isDir ? svgDir : svgFile}</div>
      <div class="trash-main">
        <div class="mgr-name">${esc((it.orig || it.name).split('/').pop())}</div>
        <div class="trash-orig">原路径：${esc(it.orig)} · 删除于 ${fmtTime(it.deleted)} · ${it.isDir ? '文件夹' : fmtSize(it.size)}</div>
      </div>`;
    el.querySelector('.trash-check').addEventListener('change', (e) => {
      if (e.target.checked) trashSel.add(it.name);
      else trashSel.delete(it.name);
      updateTrashBatchUI();
    });
    const right = document.createElement('div');
    right.className = 'right-col';
    right.appendChild(mkAction('恢复', 'btn-primary mini', async () => {
      try {
        const r = await api(BASE + '/api/trash/restore', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: it.name })
        });
        toast('已恢复到 ' + ((r && r.path) || '原位置'));
        loadTrash(); loadList(state.curPath);
      } catch (e) { toast(e.message); }
    }));
    right.appendChild(mkAction('彻底删除', 'btn-soft mini btn-danger', async () => {
      if (!(await askConfirm('彻底删除', `彻底删除「${it.orig}」？此操作不可恢复。`))) return;
      try {
        await api(BASE + '/api/trash/purge', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: it.name })
        });
        toast('已彻底删除'); loadTrash();
      } catch (e) { toast(e.message); }
    }));
    el.appendChild(right);
    box.appendChild(el);
  });
}
function updateTrashBatchUI() {
  const btnR = $('#trash-batch-restore'), btnP = $('#trash-batch-purge'), all = $('#trash-check-all');
  if (btnR) btnR.disabled = trashSel.size === 0;
  if (btnP) btnP.disabled = trashSel.size === 0;
  if (all) {
    const boxes = $$('#trash-list .trash-check');
    all.checked = boxes.length > 0 && trashSel.size === boxes.length;
    all.indeterminate = trashSel.size > 0 && trashSel.size < boxes.length;
  }
}
on('#trash-check-all', 'change', () => {
  const on_ = $('#trash-check-all').checked;
  $$('#trash-list .trash-check').forEach(c => {
    c.checked = on_;
    if (on_) trashSel.add(c.dataset.name); else trashSel.delete(c.dataset.name);
  });
  updateTrashBatchUI();
});
on('#trash-batch-restore', 'click', async () => {
  const names = Array.from(trashSel);
  if (!names.length) return;
  let ok = 0, fail = 0;
  for (const n of names) {
    try {
      await api(BASE + '/api/trash/restore', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: n })
      });
      ok++;
    } catch (e) { fail++; }
  }
  toast(`恢复完成：成功 ${ok}${fail ? `，失败 ${fail}` : ''}`);
  loadTrash(); loadList(state.curPath);
});
on('#trash-batch-purge', 'click', async () => {
  const names = Array.from(trashSel);
  if (!names.length) return;
  if (!(await askConfirm('批量彻底删除', `彻底删除选中的 ${names.length} 项？此操作不可恢复。`))) return;
  let ok = 0, fail = 0;
  for (const n of names) {
    try {
      await api(BASE + '/api/trash/purge', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: n })
      });
      ok++;
    } catch (e) { fail++; }
  }
  toast(`已彻底删除 ${ok} 项${fail ? `，失败 ${fail} 项` : ''}`);
  loadTrash();
});
on('#trash-clear', 'click', async () => {
  if (!(await askConfirm('清空回收站', '彻底删除回收站内的全部内容？此操作不可恢复。'))) return;
  try {
    const r = await api(BASE + '/api/trash/clear', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    if (!r) return; // 会话过期时 api() 返回 null，直接取 r.removed 会抛 TypeError
    toast(`已清空 ${r.removed} 项`); loadTrash();
  } catch (e) { toast(e.message); }
});
