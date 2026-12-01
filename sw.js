// Reeden 主题预览器 · 字体永久缓存 + 页面秒开 Service Worker
// 目的：iOS/安卓「添加到主屏幕」的独立 Web App 不共享浏览器缓存且会被系统清理，
// 导致每次冷启动重新下载字体。这里把字体做 cache-first 永久缓存，
// 首次下载后永久命中本地，不再走网络（字体文件不会变，缓存无需失效策略）。
// 页面（scan.html）：缓存先行（秒开），后台静默下载最新版并写入缓存；
// 内容有变化时通知页面弹「发现新版本，点击更新」，点击刷新即切新版。
// —— 之前是「网络优先 2 秒超时」，且每次 SW 激活都会清空 HTML 缓存：
//    导致更新一次网站，每台设备都要跨境完整重下 269KB，打开非常慢。已改。
const FONT_CACHE = 'reeden-fonts-v2';
const FONT_RE = /\.(woff2?|ttf|otf)$/i;
// 页面缓存版本号保持不变：activate 只清「非当前版本」的旧缓存，
// 当前缓存跨版本保留，由 fetch 阶段后台更新内容，因此无需随发布换号。
const HTML_CACHE = 'reeden-html-v63';
// install 阶段：先接管页面，字体按需加载（用户选中时 fetch）；不做全量预缓存，
// 避免首屏一次性下载多个字体拖慢打开速度。汇文较大，activate 后再后台预缓存。
self.addEventListener('install', e => { self.skipWaiting(); });
self.addEventListener('activate', e => e.waitUntil((async () => {
  await self.clients.claim();   // 先接管页面，下面的字体下载不阻塞渲染
  // 只清非当前版本的 HTML 缓存：当前缓存保留（内容由后台更新），
  // 这样升级 sw.js 后已缓存的设备仍然秒开，不再整页重下。字体缓存保留。
  try {
    const oldKeys = await caches.keys();
    for (const k of oldKeys) if (k.indexOf('reeden-html-v') === 0 && k !== HTML_CACHE) await caches.delete(k);
  } catch (err) {}
  // 后台预缓存全部字体：汇文（3.4MB，海报最常用）先落盘，其余四款随后。
  // 这样「生成海报」时字体永远命中本地缓存，不再因字体重新下载而拖慢生成。
  try {
    const c = await caches.open(FONT_CACHE);
    if (!(await c.match('huiwen.woff2'))) {
      await c.add(new Request('huiwen.woff2', { cache: 'reload' })).catch(() => {});
    }
    ['hei.woff2', 'song.woff2', 'kai.woff2', 'yuan.woff2'].forEach(f => {
      c.match(f).then(has => { if (!has) c.add(new Request(f, { cache: 'reload' })).catch(() => {}); });
    });
  } catch (err) {}
})()));
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  // 页面导航：只接管 scan.html（应用本体）。缓存先行秒开，后台下载最新版：
  // 内容有变化 → 记录「待提示」标记 + 通知页面弹「发现新版本，点击更新」，
  // 点击 reload 即用新版（reload 时缓存已写完，立即拿到新版）；内容没变 → 无感。
  // 其他入口（根地址 index.html 等）不接管，走浏览器默认行为。
  if (req.mode === 'navigate') {
    // 根地址（/）与 index.html 一并接管：统一回 scan.html（三份入口内容相同）。
    // 否则从根地址打开不命中缓存，跨境拥堵时 Safari 会等不到响应直接报错。
    const p = new URL(req.url).pathname;
    const isRoot = p === '/' || /\/index\.html$/.test(p);
    if (!/\/scan\.html$/.test(p) && !isRoot) return;
    const target = isRoot ? new URL('scan.html', self.registration.scope) : req;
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
  const url = new URL(req.url);
  if (!FONT_RE.test(url.pathname)) return;
  e.respondWith((async () => {
    const cache = await caches.open(FONT_CACHE);
    const hit = await cache.match(req);
    if (hit) return hit;
    try {
      const res = await fetch(req, { cache: 'force-cache' });
      if (res && res.ok) cache.put(req, res.clone());
      return res;
    } catch (err) {
      return hit || Response.error();
    }
  })());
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
      const cur = await cache.match(new URL('scan.html', self.registration.scope).href);
      if (!cur) return;
      const txt = await cur.text();
      if (hashStr(txt) === await mk.text() && e.source) {
        e.source.postMessage({ type: 'REEDEN_NEW_VERSION' });
      }
    } catch (err) {}
  })());
});
