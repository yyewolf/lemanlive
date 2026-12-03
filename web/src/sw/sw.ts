/// <reference lib="webworker" />
import { strategies } from './cache';
import { classify } from './route';

declare const self: ServiceWorkerGlobalScope;

// Both are replaced by scripts/precache.mjs after the build: the files to precache and a hash of that list.
const PRECACHE: string[] = JSON.parse('__PRECACHE__');
const BUILD_ID = '__BUILD_ID__';

const SHELL = `ll-shell-${BUILD_ID}`;
const PRECACHED = new Set(PRECACHE);

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL);
      // `reload`: the HTTP cache must not hand the precache a file from an older build
      await cache.addAll(PRECACHE.map((p) => new Request(p, { cache: 'reload' })));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) if (name.startsWith('ll-shell-') && name !== SHELL) await caches.delete(name);
      await self.clients.claim();
    })(),
  );
});

// one instance: its store counters must outlive a request
const cached = strategies({ caches, fetch: (r) => fetch(r), shell: SHELL });

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const route = classify({ method: req.method, mode: req.mode, url: req.url }, self.location.origin, PRECACHED);
  if (route === 'bypass' || route === 'ignore') return; // the browser handles it
  event.respondWith(cached[route](req, (work) => event.waitUntil(work)));
});
