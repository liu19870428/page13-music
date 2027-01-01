/* 我的音乐 Service Worker：让页面可加到主屏（PWA），离线能打开界面。
   音乐和接口请求不缓存，全部走网络，后台/锁屏播放不受影响。 */
const CACHE = "mymusic-13src-1.0.0";
const SHELL = ["./", "index.html", "manifest.json", "icon-192.png", "icon-512.png", "favicon.ico"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  // 跨域（GD 接口、音乐直链、封面）和代理请求：直接走网络，绝不缓存
  if (url.origin !== self.location.origin || url.pathname.endsWith("/proxy") || url.pathname.includes("/api/")) return;
  if (e.request.method !== "GET") return;
  // 页面导航：先网络（拿最新版），没网才用缓存
  if (e.request.mode === "navigate") {
    e.respondWith(fetch(e.request).catch(() => caches.match("index.html")));
    return;
  }
  // 同域静态文件：缓存优先，没有再网络并存一份
  e.respondWith(
    caches.match(e.request).then((hit) => hit || fetch(e.request).then((r) => {
      const copy = r.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
      return r;
    }))
  );
});
