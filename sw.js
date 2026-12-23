self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(clients.claim()));
self.addEventListener("fetch", e => {
  const r = e.request;
  if (r.method !== "GET" || new URL(r.url).origin !== location.origin) return;
  e.respondWith(fetch(r).then(res => {const c = res.clone();caches.open("hj1").then(x => x.put(r, c));return res})
    .catch(() => caches.match(r).then(x => x || caches.match("./"))));
});
