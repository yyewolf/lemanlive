export type Route = 'bypass' | 'navigate' | 'shell' | 'tile' | 'style' | 'ignore';

export const TILE_MAX = 3000;
export const TILE_FLOOR = 2700;
export const STYLE_MAX = 600;
export const STYLE_FLOOR = 540;
/** Trimming runs at most once per this many stores. */
export const TRIM_EVERY = 100;

const NEVER_CACHED = ['/api/', '/openapi', '/docs', '/healthz'];
const TILE_FILE = /\.(pbf|png|jpg|webp)$/;
// Glyph ranges end in .pbf and sprites in .png, but they are style assets, not map tiles.
const STYLE_PATH = /^\/(fonts|sprites)\//;

/** Which handler a request belongs to; the first matching rule wins. `precached` holds same-origin paths. */
export function classify(req: { method: string; mode: string; url: string }, origin: string, precached: ReadonlySet<string>): Route {
  const url = new URL(req.url);
  if (req.method !== 'GET') return 'bypass';
  if (url.origin === origin) {
    if (NEVER_CACHED.some((p) => url.pathname.startsWith(p))) return 'bypass';
    if (req.mode === 'navigate') return 'navigate';
    return precached.has(url.pathname) ? 'shell' : 'ignore';
  }
  if (url.hostname === 'tiles.openfreemap.org') return TILE_FILE.test(url.pathname) && !STYLE_PATH.test(url.pathname) ? 'tile' : 'style';
  if (url.hostname === 'wmts.geo.admin.ch' || url.hostname === 'data.geopf.fr' || url.hostname === 'tiles.mapterhorn.com') return 'tile';
  return 'ignore';
}

/** How many of the oldest entries to delete from a cache holding `count`: none up to `max`, else down to `floor`. */
export function trimTarget(count: number, max: number, floor: number): number {
  return count <= max ? 0 : count - floor;
}
