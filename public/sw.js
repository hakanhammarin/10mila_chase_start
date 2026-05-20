// Chase Start — Service Worker.
//
// Strategy:
//   - App shell (HTML, CSS, JS, horn.wav, manifest) is precached on install.
//   - Bump VERSION on each deploy so the activate step purges old caches.
//   - skipWaiting + clients.claim so the new SW is active on next reload.
//   - SSE (/events) and the refresh endpoint MUST NOT be cached — they are
//     passed straight through to the network.

const VERSION = "v1";
const CACHE_NAME = `chase-start-${VERSION}`;

const APP_SHELL = [
  "/",
  "/index.html",
  "/styles.css",
  "/app.js",
  "/manifest.json",
  "/horn.wav",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      // Use individual puts so a missing /horn.wav doesn't break the whole
      // install (the file is operator-supplied per PLAN §7).
      await Promise.all(
        APP_SHELL.map(async (url) => {
          try {
            const res = await fetch(url, { cache: "no-cache" });
            if (res.ok) await cache.put(url, res);
          } catch {
            /* skip — will retry on next install */
          }
        }),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names.filter((n) => n !== CACHE_NAME).map((n) => caches.delete(n)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // Bypass: SSE stream and any non-GET / non-same-origin request.
  if (req.method !== "GET") return;
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/events")) return;
  if (url.pathname.startsWith("/refresh")) return;
  if (url.pathname.startsWith("/healthz")) return;
  if (url.pathname.startsWith("/classes")) return;

  // Cache-first for app shell, network-first for everything else with a
  // cache fallback.
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(req);
      if (cached) {
        // Refresh in background.
        fetch(req)
          .then((res) => {
            if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
          })
          .catch(() => {});
        return cached;
      }
      try {
        const res = await fetch(req);
        if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
        return res;
      } catch (err) {
        // Offline + not in cache. For navigation requests fall back to the
        // root so the kiosk still loads the app shell.
        if (req.mode === "navigate") {
          const root = await cache.match("/");
          if (root) return root;
        }
        throw err;
      }
    })(),
  );
});
