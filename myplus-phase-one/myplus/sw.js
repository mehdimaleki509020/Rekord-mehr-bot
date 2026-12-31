const shellCache = "myplus-shell-2";
const home = "/myplus/";
const shellAssets = [
  home,
  "/myplus/app.css",
  "/myplus/app.js",
  "/myplus/non-electric-icon-192.png",
];

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    await caches.open(shellCache).then(cache =>
      cache.addAll(shellAssets.map(path => new Request(path, { cache: "reload" })))
    ).catch(() => {});
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys().catch(() => []);
    await Promise.all(keys.filter(key => key.startsWith("myplus-shell-") && key !== shellCache)
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

function connectionPage() {
  return new Response(
    '<!doctype html><html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>مای‌پلاس</title><h1>ارتباط با مای‌پلاس برقرار نشد</h1><p>لینک را در Safari یا Chrome باز کنید یا با یک شبکه دیگر دوباره امتحان کنید.</p><p><a href="">تلاش دوباره</a></p>',
    { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}

async function loadShell(request, path) {
  try {
    const response = await fetch(request, { cache: "no-cache" });
    if (response.ok && response.type === "basic") {
      await caches.open(shellCache).then(cache => cache.put(path, response.clone())).catch(() => {});
    }
    return response;
  } catch {
    const cached = await caches.match(path, { cacheName: shellCache }).catch(() => undefined);
    return cached || (path === home ? connectionPage() : Response.error());
  }
}

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  // Only public UI assets go into this cache. Sign-in, reports and upload requests keep their live path.
  if (url.origin !== self.location.origin || !shellAssets.includes(url.pathname)) return;
  if (url.pathname === home && request.mode !== "navigate") return;
  event.respondWith(loadShell(request, url.pathname));
});
