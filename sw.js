// Service worker for FreshMart PWA.
// Caches the app shell so it works offline and installs to the home screen.
// The big ML model weights from cdn.jsdelivr.net / huggingface.co are
// cached on first use via a runtime "stale-while-revalidate" strategy.

const CACHE_VERSION = "v2";
const SHELL_CACHE = `freshmart-shell-${CACHE_VERSION}`;
const RUNTIME_CACHE = `freshmart-runtime-${CACHE_VERSION}`;

// Files that make up the "app shell" — pre-cached on install.
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./data.js",
  "./ai.js",
  "./app.js",
  "./manifest.webmanifest",
  "./icon.svg",
  "./qrcodes.html",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => ![SHELL_CACHE, RUNTIME_CACHE].includes(k))
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);

  // Same-origin app shell → cache-first.
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req)
            .then((res) => {
              const copy = res.clone();
              caches.open(SHELL_CACHE).then((c) => c.put(req, copy));
              return res;
            })
            .catch(() => caches.match("./index.html")),
      ),
    );
    return;
  }

  // Cross-origin (CDN scripts, ML model weights) → stale-while-revalidate.
  // First load fetches normally; subsequent loads return the cached copy
  // instantly while a background fetch refreshes it.
  event.respondWith(
    caches.open(RUNTIME_CACHE).then((cache) =>
      cache.match(req).then((cached) => {
        const network = fetch(req)
          .then((res) => {
            // Only cache successful, basic/cors responses
            if (res && (res.status === 200 || res.type === "opaque")) {
              cache.put(req, res.clone());
            }
            return res;
          })
          .catch(() => cached);
        return cached || network;
      }),
    ),
  );
});
