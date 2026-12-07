const CACHE_NAME = "vaultstream-shell-v5";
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

function isCacheableBasicOk(res) {
  return Boolean(res && res.status === 200 && res.type === "basic");
}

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

  // Register a single synchronous waitUntil promise per fetch (Safari throws InvalidStateError
  // if event.waitUntil is called asynchronously inside .then())
  let finishBg;
  const bgDone = new Promise((resolve) => {
    finishBg = resolve;
  });
  event.waitUntil(bgDone);

  const cacheInBackground = (req, res) => {
    const copy = res.clone();
    caches
      .open(CACHE_NAME)
      .then((c) => c.put(req, copy))
      .catch(() => undefined)
      .finally(() => finishBg());
  };

  // Immutable content-hashed Next.js static chunks & icons -> Cache-First (0ms!)
  // Guard against ever caching a 404/HTML fallback response for JS/CSS assets.
  if (
    url.pathname.startsWith("/_next/static/") ||
    url.pathname === "/icon.svg" ||
    url.pathname === "/manifest.webmanifest"
  ) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) {
          finishBg();
          return cached;
        }
        return fetch(event.request)
          .then((res) => {
            const ct = res.headers.get("content-type") || "";
            const isStaticAsset = url.pathname.startsWith("/_next/static/");
            const validType = !isStaticAsset || !ct.includes("text/html");
            if (isCacheableBasicOk(res) && validType) {
              cacheInBackground(event.request, res);
            } else {
              finishBg();
            }
            return res;
          })
          .catch((err) => {
            finishBg();
            throw err;
          });
      })
    );
    return;
  }

  // App HTML -> Network-First with 2.5s timeout so offline/flaky Wi-Fi falls back to cached shell fast!
  event.respondWith(
    (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      try {
        const res = await fetch(event.request, { signal: controller.signal });
        clearTimeout(timer);
        if (isCacheableBasicOk(res)) {
          cacheInBackground(event.request, res);
        } else {
          finishBg();
        }
        return res;
      } catch {
        clearTimeout(timer);
        finishBg();
        const exact = await caches.match(event.request);
        if (exact) return exact;
        if (event.request.mode === "navigate") {
          const root = await caches.match("/");
          if (root) return root;
        }
        return new Response("Offline", { status: 503, statusText: "Offline" });
      }
    })()
  );
});
