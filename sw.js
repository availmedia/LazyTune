// Service worker: lets LazyTune be installed as an app and run with no internet.
//
// Network first: when online you always get the latest files (and the cache is refreshed);
// when offline, or the local server is not running, the cached copy is used.
// Test pages and logs are never cached.

const VERSION = 'lazytune-v2';

// Keep in sync with the app's files (a test checks every entry loads).
const APP_FILES = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
  'js/main.js',
  'js/worker.js',
  'js/analysis/analyze.js',
  'js/blackbox/decoder.js',
  'js/blackbox/flightlog.js',
  'js/dsp/fft.js',
  'js/dsp/spectrum.js',
  'js/dsp/stepresponse.js',
  'js/engine/cli.js',
  'js/engine/rules.js',
  'js/engine/sources.js',
  'js/engine/styles.js',
  'js/engine/thresholds.js',
  'js/engine/validator.js',
  'js/serial/backups.js',
  'js/serial/cli.js',
  'js/serial/fc.js',
  'js/serial/msp.js',
  'js/serial/writer.js',
  'js/ui/apply.js',
  'js/ui/charts.js',
  'js/ui/pwa.js',
  'js/ui/usb.js',
];

const SKIP = /\/(tests|logs)\//;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then((cache) => cache.addAll(APP_FILES.map((f) => new Request(f, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('lazytune-') && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || SKIP.test(url.pathname)) return;
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(VERSION).then((cache) => cache.put(req, copy));
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(req, { ignoreSearch: true });
        if (cached) return cached;
        if (req.mode === 'navigate') return caches.match('index.html');
        return Response.error();
      }),
  );
});
