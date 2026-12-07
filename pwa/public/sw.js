const CACHE_NAME = "vaultstream-shell-v4";
const SHELL_ASSETS = ["/", "/manifest.webmanifest", "/icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).catch(() => undefined)
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) {
    return;
  }
  // Never intercept Cloudflare Pages Functions API streams (/api/proxy, /api/extract)
  if (url.pathname.startsWith("/api/")) {
    return;
  }

  // Immutable content-hashed Next.js static chunks & icons -> Cache-First (0ms!)
  // Guard against ever caching a 404/HTML fallback response for JS/CSS assets.
  if (
    url.pathname.startsWith("/_next/static/") ||
    url.pathname === "/icon.svg" ||
    url.pathname === "/manifest.webmanifest"
  ) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached;
        return fetch(event.request).then((res) => {
          const ct = res.headers.get("content-type") || "";
          const isStaticAsset = url.pathname.startsWith("/_next/static/");
          const validType = !isStaticAsset || !ct.includes("text/html");
          if (res && res.ok && validType) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(event.request, copy)).catch(() => undefined);
          }
          return res;
        });
      })
    );
    return;
  }

  // App HTML -> Network-First (always matches latest deploy chunk hashes!) with fast offline/cache fallback
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(event.request, copy)).catch(() => undefined);
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
