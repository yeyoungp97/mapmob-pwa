/* MapMob PWA service worker — static only, no backend.
 *
 * - Precache: ./ , ./index.html , ./sync.js (Cloud Sync client) ,
 *   ./manifest.webmanifest and the 4 icons.
 * - Same-origin GET only: network-first, so a new deploy shows on the next
 *   open; when offline the cached copy answers instead.
 * - Cross-origin requests and non-GET requests are left untouched.
 * - Google Analytics (googletagmanager.com gtag.js, google-analytics.com
 *   beacons) is never cached and never answered from the cache: those hosts
 *   are named explicitly below and passed straight through to the network.
 * - Every path is relative to this file, so the same worker works at the
 *   site root and under a sub-path such as https://<id>.github.io/<repo>/.
 */
var VERSION = 'mapmob-pwa-v38';
var PRECACHE = [
  './',
  './index.html',
  './sync.js',
  './manifest.webmanifest?v=4',
  './icons/icon-180.png?v=4',
  './icons/icon-192.png?v=4',
  './icons/icon-512.png?v=4',
  './icons/icon-512-maskable.png?v=4'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(VERSION)
      .then(function (cache) { return cache.addAll(PRECACHE); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys()
      .then(function (keys) {
        return Promise.all(keys.filter(function (k) { return k !== VERSION; }).map(function (k) { return caches.delete(k); }));
      })
      .then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  var url;
  try { url = new URL(req.url); } catch (e) { return; }
  /* Google Analytics: network passthrough only — never respondWith, never
     cache.put, never a cached answer when offline. */
  var host = String(url.hostname || '').toLowerCase();
  if (/(^|\.)googletagmanager\.com$/.test(host) || /(^|\.)google-analytics\.com$/.test(host) || /(^|\.)analytics\.google\.com$/.test(host)) return;
  if (url.origin !== self.location.origin) return;
  event.respondWith(
    fetch(req).then(function (res) {
      if (res && res.ok && res.type === 'basic') {
        var copy = res.clone();
        caches.open(VERSION).then(function (cache) { cache.put(req, copy); }).catch(function () {});
      }
      return res;
    }).catch(function () {
      return caches.match(req, { ignoreSearch: true }).then(function (hit) {
        if (hit) return hit;
        if (req.mode === 'navigate') return caches.match('./index.html');
        return Response.error();
      });
    })
  );
});
