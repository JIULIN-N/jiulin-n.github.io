// Reeden 主题预览器 · 字体永久缓存 + 页面秒开 Service Worker
// 目的：iOS/安卓「添加到主屏幕」的独立 Web App 不共享浏览器缓存且会被系统清理，
// 导致每次冷启动重新下载字体。这里把字体做 cache-first 永久缓存，
// 首次下载后永久命中本地，不再走网络（字体文件不会变，缓存无需失效策略）。
// 页面（preview.html）：缓存先行（秒开），后台静默下载最新版并写入缓存；
// 内容有变化时通知页面弹「发现新版本，点击更新」，点击刷新即切新版。
// —— 之前是「网络优先 2 秒超时」，且每次 SW 激活都会清空 HTML 缓存：
//    导致更新一次网站，每台设备都要跨境完整重下 269KB，打开非常慢。已改。
// 【已移除字体缓存】字体不再从网络分发，全部由用户「＋字体」导入并持久化在 IndexedDB，
// 无需 SW 缓存。SW 现只负责：页面缓存先行秒开 + 新版本提示。
// 页面缓存版本号：activate 只清「非当前版本」的旧缓存。
// 【v65 · 入口改名 scan.html → preview.html】升级一次版本号，强制删掉旧版缓存里的
// /scan.html 条目，让改名干净切换，不残留旧入口。
// 【v64 · 防 index 被劫持】曾升级版本号强制删掉旧版 SW 留下的 v63 缓存——
// 旧版曾把 /index.html、/ 做 cache-first 缓存，用户改了 index 小工具却仍读到旧内容。
// 之后保持版本号不变，当前缓存跨版本保留，由 fetch 阶段后台更新内容。
const HTML_CACHE = 'reeden-html-v65';

// ===== 收纳盒（index.html / 根路径）缓存优先 · 独立命名空间 =====
// 只接管 scope 直属的 '/' 与 '/index.html'，用独立缓存 htmlbox-shell-v1；
// 与主题预览器的 reeden-* 缓存完全隔离，activate 的清理逻辑也不会碰它。
// 收纳盒页面自带构建号检测（fetch location.href 比对 hb:build-），负责提示用户刷新；
// 版本检测的 fetch 不是 navigate 请求，不受本缓存逻辑拦截，仍直连网络拿最新版。
const HB_CACHE = 'htmlbox-shell-v1';
function isHbShell(p) {
  let scopePath = '/';
  try { scopePath = new URL(self.registration.scope).pathname || '/'; } catch (err) {}
  if (!scopePath.endsWith('/')) scopePath += '/';
  return (p === scopePath || p === scopePath + 'index.html');
}

// 收纳盒后台更新：节流(6小时) + 延迟(3秒) + 超时(8秒) + 普通fetch(允许HTTP缓存/304)。
// 目的：慢网下绝不在导航关键期发起强制全量下载，避免「一直在加载」。
let _hbLastBg = 0;
function hbScheduleUpdate(target, cache) {
  const now = Date.now();
  if (now - _hbLastBg < 6 * 60 * 60 * 1000) return;   // 6小时内已更新过就不再下载
  _hbLastBg = now;
  setTimeout(function () {
    hbFetchTimeout(target, 8000).then(function (net) {
      if (net && net.ok) { try { cache.put(target, net.clone()); } catch (err) {} }
    }).catch(function () {});
  }, 3000);
}
function hbFetchTimeout(req, ms) {
  let ctl = null, tid = null;
  try { ctl = new AbortController(); tid = setTimeout(function () { ctl.abort(); }, ms); } catch (err) {}
  return fetch(req, ctl ? { signal: ctl.signal } : undefined)
    .then(function (r) { if (tid) clearTimeout(tid); return r; })
    .catch(function (e) { if (tid) clearTimeout(tid); return null; });
}

// install 阶段：先接管页面，字体按需加载（用户选中时 fetch）；不做全量预缓存，
// 避免首屏一次性下载多个字体拖慢打开速度。汇文较大，activate 后再后台预缓存。
self.addEventListener('install', e => { self.skipWaiting(); });
self.addEventListener('activate', e => e.waitUntil((async () => {
  await self.clients.claim();   // 先接管页面，下面的字体下载不阻塞渲染
  // 只清非当前版本的 HTML 缓存：当前缓存保留（内容由后台更新），
  // 这样升级 sw.js 后已缓存的设备仍然秒开，不再整页重下。
  // 【去内嵌字体】不再预缓存 .woff2：应用已不分发字体文件，全部由用户「＋字体」导入
  // （导入字体存 IndexedDB，不走网络，无需 SW 缓存）。
  try {
    const oldKeys = await caches.keys();
    for (const k of oldKeys) if (k.indexOf('reeden-html-v') === 0 && k !== HTML_CACHE) await caches.delete(k);
    // 清掉旧版本残留的字体缓存，释放磁盘
    const fk = await caches.keys();
    for (const k of fk) if (k.indexOf('reeden-fonts-') === 0) await caches.delete(k);
    // 【防 index 被劫持】把本应用缓存里任何「非 preview.html」的页面条目删掉：
    // 旧版 SW 曾把 /index.html、/ 存进缓存，导致用户的小工具读到过期内容。
    // 只遍历本应用自己的 reeden-* 缓存，绝不动其他站点/应用的缓存（含 htmlbox-*）。
    const ack = await caches.keys();
    for (const k of ack) {
      if (k.indexOf('reeden-') !== 0) continue;
      const c = await caches.open(k);
      const keys = await c.keys();
      for (const r of keys) {
        try {
          const p = new URL(r.url).pathname;
          if (!p.endsWith('/preview.html')) await c.delete(r);   // index.html、/ 等一律清掉
        } catch (err) {}
      }
    }
  } catch (err) {}
})()));
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  // 页面导航：只接管 preview.html（应用本体）。缓存先行秒开，后台下载最新版：
  // 内容有变化 → 记录「待提示」标记 + 通知页面弹「发现新版本，点击更新」，
  // 点击 reload 即用新版（reload 时缓存已写完，立即拿到新版）；内容没变 → 无感。
  // 【重要 · 不干扰同域其他小工具】本应用的入口只有 preview.html 一个文件：
  //   index.html 这个文件名已被用户用于其他小工具，根路径 '/' 也可能是小工具首页，
  //   所以绝不能接管 '/' 和 '/index.html'，否则会把小工具劫持到主题预览器。
  //   只精确匹配 scope 直属的 preview.html，其它任何路径一律走浏览器默认行为。
  if (req.mode === 'navigate') {
    const p = new URL(req.url).pathname;

    // ===== 收纳盒：'/' 与 '/index.html' 缓存优先秒开，后台静默更新 =====
    // 独立缓存，不提示（收纳盒页面自带构建号检测负责提示刷新）；
    // 其他路径（preview.html、font.html、star.html 等）一律不受影响。
    if (isHbShell(p)) {
      const target = req;
      e.respondWith((async () => {
        const cache = await caches.open(HB_CACHE);
        const hit = await cache.match(target);
        if (hit) {
          // 有缓存：立即返回秒开。后台更新走节流+延迟+超时，绝不在导航期强制全量下载。
          hbScheduleUpdate(target, cache);
          return hit;
        }
        // 首次无缓存：普通 fetch（允许 HTTP 缓存/304，不强制 reload），带超时兜底。
        const net = await hbFetchTimeout(target, 8000);
        if (net && net.ok) { try { await cache.put(target, net.clone()); } catch (err) {} }
        return net || Response.error();
      })());
      return;
    }

    // 计算本应用 scope 的根路径（通常 '/'）；只认 scope 直属的 preview.html
    let scopePath = '/';
    try { scopePath = new URL(self.registration.scope).pathname || '/'; } catch (err) {}
    if (!scopePath.endsWith('/')) scopePath += '/';
    const rootScan = scopePath + 'preview.html';
    if (p !== rootScan) return;   // '/'、'/index.html'、子目录工具等一律不接管
    const target = req;
    e.respondWith((async () => {
      const cache = await caches.open(HTML_CACHE);
      const hit = await cache.match(target);
      const netP = fetch(target, { cache: 'reload' }).then(r => { if (r && r.ok) cache.put(target, r.clone()); return r; }).catch(() => null);
      if (hit) {
        e.waitUntil((async () => {
          const net = await netP;
          if (net && net.ok) {
            try {
              // 注意：不能直接用 hit.text() —— hit 的 body 已通过 respondWith 流给页面，
              // 再读会抛 Body already consumed。重新 cache.match 拿一份全新副本比对。
              const cached = await cache.match(target);
              if (!cached) return;
              const oldText = await cached.text();
              const newText = await net.text();
              if (oldText !== newText) {
                await setNewVerMarker(newText);          // 标记兜底：页面后加载也可询问到
                const cs = await self.clients.matchAll();
                cs.forEach(c => { try { c.postMessage({ type: 'REEDEN_NEW_VERSION' }); } catch (err) {} });
              }
            } catch (err) {}
          }
        })());
        return hit;   // 有缓存：立即返回，秒开
      }
      const net = await netP;
      return net || Response.error();
    })());
    return;
  }
  // 【已移除字体缓存分支】非页面请求一律走浏览器默认行为（字体等资源已不走网络）
});
// 「待提示新版本」标记：内容哈希存进缓存，页面加载完成后主动询问（REEDEN_CHECK）。
// 兜底覆盖竞态：SW 后台下载完成早于页面挂好 message 监听器（快网/首次接管时可能发生）。
const NEWVER_URL = new URL('__reeden-newver', self.registration.scope).href;
function hashStr(txt) {
  let h = 0;
  for (let i = 0; i < txt.length; i++) { h = (h * 31 + txt.charCodeAt(i)) | 0; }
  return String(h);
}
async function setNewVerMarker(newText) {
  try {
    const c = await caches.open(HTML_CACHE);
    await c.put(NEWVER_URL, new Response(hashStr(newText)));
  } catch (err) {}
}
self.addEventListener('message', e => {
  if (!e.data || e.data.type !== 'REEDEN_CHECK') return;
  e.waitUntil((async () => {
    try {
      const cache = await caches.open(HTML_CACHE);
      const mk = await cache.match(NEWVER_URL);
      if (!mk) return;
      await cache.delete(NEWVER_URL);            // 无论是否提示，标记只消费一次
      const cur = await cache.match(new URL('preview.html', self.registration.scope).href);
      if (!cur) return;
      const txt = await cur.text();
      if (hashStr(txt) === await mk.text() && e.source) {
        e.source.postMessage({ type: 'REEDEN_NEW_VERSION' });
      }
    } catch (err) {}
  })());
});
