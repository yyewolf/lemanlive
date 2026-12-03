import { STYLE_FLOOR, STYLE_MAX, TILE_FLOOR, TILE_MAX, TRIM_EVERY, trimTarget } from './route';

export const STYLE_CACHE = 'll-style';
export const TILE_CACHE = 'll-tiles';
const NAV_TIMEOUT_MS = 3_000;

export type Deps = {
  caches: Pick<CacheStorage, 'open' | 'keys' | 'delete'>;
  fetch: (req: Request) => Promise<Response>;
  /** Name of the current shell cache. */
  shell: string;
};

/** Keeps the worker alive for background work: `event.waitUntil` of the request's event. */
export type Keep = (work: Promise<unknown>) => void;

/** Deletes the oldest entries (cache key order) beyond `max`, down to `floor`. */
export async function trim(cache: Cache, max: number, floor: number): Promise<void> {
  const keys = await cache.keys();
  for (const key of keys.slice(0, trimTarget(keys.length, max, floor))) await cache.delete(key);
}

/**
 * The cache strategies, over injected storage so a test can make it fail. A storage that rejects (blocked, full) never
 * fails a request: every strategy falls back to the network as if there were no worker.
 */
export function strategies(d: Deps) {
  const stores = new Map<string, number>();

  /** Stores an ok response; trims on the first store after the worker started (its counter is gone when the browser
   *  kills an idle worker) and then every TRIM_EVERY stores. */
  async function store(name: string, req: Request, res: Response, max: number, floor: number): Promise<void> {
    if (!res.ok) return;
    const cache = await d.caches.open(name);
    await cache.put(req, res);
    const n = (stores.get(name) ?? 0) + 1;
    stores.set(name, n);
    if (n === 1 || n % TRIM_EVERY === 0) await trim(cache, max, floor);
  }

  /** The cached response, or undefined when there is none or the storage fails. */
  async function lookup(name: string, req: Request | string): Promise<Response | undefined> {
    try {
      return await (await d.caches.open(name)).match(req);
    } catch {
      return undefined;
    }
  }

  return {
    store,

    /** Network first (3 s), then the precached shell; an offline deep link opens the app and the app shows its own state. */
    async navigate(req: Request, _keep?: Keep): Promise<Response> {
      const fallback = () => lookup(d.shell, '/index.html');
      try {
        const res = await Promise.race([
          d.fetch(req),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), NAV_TIMEOUT_MS)),
        ]);
        // a redirect of a navigation arrives opaque: it is a success, the browser follows it
        if (res.ok || res.type === 'opaqueredirect') return res;
        return (await fallback()) ?? res;
      } catch (err) {
        const cached = await fallback();
        if (cached) return cached;
        throw err;
      }
    },

    async shell(req: Request, _keep?: Keep): Promise<Response> {
      return (await lookup(d.shell, req)) ?? d.fetch(req);
    },

    /** Cache, then network; a failed fetch with nothing cached rejects as it would without the worker. */
    async tile(req: Request, keep: Keep): Promise<Response> {
      const hit = await lookup(TILE_CACHE, req);
      if (hit) return hit;
      const res = await d.fetch(req);
      keep(store(TILE_CACHE, req, res.clone(), TILE_MAX, TILE_FLOOR).catch(() => {}));
      return res;
    },

    /** The cached copy at once, refreshed in the background; with no copy, the network response first, stored after. */
    async style(req: Request, keep: Keep): Promise<Response> {
      const hit = await lookup(STYLE_CACHE, req);
      const net = d.fetch(req);
      keep(net.then((res) => store(STYLE_CACHE, req, res.clone(), STYLE_MAX, STYLE_FLOOR)).catch(() => {}));
      return hit ?? net;
    },
  };
}
