/// <reference lib="webworker" />
import { classify, STYLE_FLOOR, STYLE_MAX, TILE_FLOOR, TILE_MAX, TRIM_EVERY, trimTarget } from './route';

declare const self: ServiceWorkerGlobalScope;

// Both are replaced by scripts/precache.mjs after the build: the files to precache and a hash of that list.
const PRECACHE: string[] = JSON.parse('__PRECACHE__');
const BUILD_ID = '__BUILD_ID__';

const SHELL = `ll-shell-${BUILD_ID}`;
const STYLE = 'll-style';
const TILES = 'll-tiles';
const NAV_TIMEOUT_MS = 3_000;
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

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const route = classify({ method: req.method, mode: req.mode, url: req.url }, self.location.origin, PRECACHED);
  switch (route) {
    case 'navigate':
      event.respondWith(navigate(req));
      break;
    case 'shell':
      event.respondWith(shell(req));
      break;
    case 'tile':
      event.respondWith(cacheFirst(req, TILES, TILE_MAX, TILE_FLOOR));
      break;
    case 'style':
      event.respondWith(staleWhileRevalidate(event, req));
      break;
    default:
      break; // bypass and ignore: the browser handles it
  }
});

/** Network first (3 s), then the precached shell; an offline deep link opens the app and the app shows its own state. */
async function navigate(req: Request): Promise<Response> {
  const fallback = () => caches.open(SHELL).then((c) => c.match('/index.html'));
  try {
    const res = await Promise.race([
      fetch(req),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), NAV_TIMEOUT_MS)),
    ]);
    if (res.ok) return res;
    return (await fallback()) ?? res;
  } catch (err) {
    const cached = await fallback();
    if (cached) return cached;
    throw err;
  }
}

async function shell(req: Request): Promise<Response> {
  const cache = await caches.open(SHELL);
  return (await cache.match(req)) ?? fetch(req);
}

const stores = new Map<string, number>();

/** Stores an ok response; every TRIM_EVERY stores the oldest entries beyond `max` are deleted down to `floor`. */
async function store(name: string, req: Request, res: Response, max: number, floor: number): Promise<void> {
  if (!res.ok) return;
  const cache = await caches.open(name);
  await cache.put(req, res);
  const n = (stores.get(name) ?? 0) + 1;
  stores.set(name, n);
  if (n % TRIM_EVERY !== 0) return;
  const keys = await cache.keys();
  for (const key of keys.slice(0, trimTarget(keys.length, max, floor))) await cache.delete(key);
}

/** Cache, then network; a failed fetch with nothing cached rejects as it would without the worker. */
async function cacheFirst(req: Request, name: string, max: number, floor: number): Promise<Response> {
  const cache = await caches.open(name);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  void store(name, req, res.clone(), max, floor).catch(() => {}); // a full or blocked store must not fail the tile
  return res;
}

/** The cached copy at once, refreshed in the background; with no copy, the network. */
async function staleWhileRevalidate(event: FetchEvent, req: Request): Promise<Response> {
  const cache = await caches.open(STYLE);
  const hit = await cache.match(req);
  const refresh = fetch(req).then(async (res) => {
    await store(STYLE, req, res.clone(), STYLE_MAX, STYLE_FLOOR).catch(() => {});
    return res;
  });
  if (!hit) return refresh;
  event.waitUntil(refresh.catch(() => {}));
  return hit;
}
