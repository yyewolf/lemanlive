/** The shareable part of the app's state, kept in the URL hash: `#map=zoom/lat/lon/bearing/pitch&trip=<id>&follow=1`, or
 *  `&stop=<id>` in place of the trip: one or the other is selected, never both (a hash with both keeps the trip). */
export type View = { zoom: number; lat: number; lon: number; bearing: number; pitch: number };
export type Scene = { view: View | null; trip: string | null; stop: string | null; follow: boolean };

// The map's limits (map.ts builds the map with these, so the parser cannot drift from it) and Web Mercator latitude.
export const MAX_ZOOM = 22;
export const MAX_PITCH = 60;
const MAX_LAT = 85;
const MAX_LON = 180;
const MAX_BEARING = 360;
const MAX_ID_LENGTH = 300;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

const NUMBER = /^-?\d+(\.\d+)?$/;

const fixed = (n: number, dp: number): string => {
  const s = n.toFixed(dp);
  return /^-0(\.0+)?$/.test(s) ? s.slice(1) : s; // no "-0.0000"
};
const whole = (n: number): string => String(Math.round(n) + 0); // + 0 turns -0 into 0

export function formatHash(s: Scene): string {
  const parts: string[] = [];
  if (s.view) {
    const v = s.view;
    // clamped first, so rounding can never write a value the parser rejects
    const zoom = clamp(v.zoom, 0, MAX_ZOOM);
    const lat = clamp(v.lat, -MAX_LAT, MAX_LAT);
    const lon = clamp(v.lon, -MAX_LON, MAX_LON);
    const bearing = clamp(v.bearing, -MAX_BEARING, MAX_BEARING);
    const pitch = clamp(v.pitch, 0, MAX_PITCH);
    parts.push(`map=${fixed(zoom, 2)}/${fixed(lat, 4)}/${fixed(lon, 4)}/${whole(bearing)}/${whole(pitch)}`);
  }
  if (s.trip !== null) {
    parts.push(`trip=${encodeURIComponent(s.trip)}`);
    if (s.follow) parts.push('follow=1');
  } else if (s.stop !== null) {
    parts.push(`stop=${encodeURIComponent(s.stop)}`);
  }
  return parts.length ? `#${parts.join('&')}` : '';
}

function parseView(v: string): View | null {
  const p = v.split('/');
  if (p.length !== 5 || !p.every((x) => NUMBER.test(x))) return null;
  const [zoom, lat, lon, bearing, pitch] = p.map(Number);
  if (zoom < 0 || zoom > MAX_ZOOM || Math.abs(lat) > MAX_LAT || Math.abs(lon) > MAX_LON) return null;
  if (Math.abs(bearing) > MAX_BEARING || pitch < 0 || pitch > MAX_PITCH) return null;
  return { zoom, lat, lon, bearing, pitch };
}

/** A trip or stop id. */
function parseId(v: string): string | null {
  try {
    const id = decodeURIComponent(v);
    // "." and ".." would change the path of /api/trips/<id> or /api/stops/<id>
    if (id === '' || id === '.' || id === '..' || id.length > MAX_ID_LENGTH || /[\u0000-\u001f\u007f]/.test(id)) return null;
    return id;
  } catch {
    return null; // malformed percent-escape
  }
}

/** Reads the hash as typed by a user or found in a link: anything unusable falls back to "nothing". Never throws. */
export function parseHash(hash: string): Scene {
  const seen = new Map<string, string>();
  for (const part of hash.replace(/^#/, '').split('&')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq);
    if (!seen.has(key)) seen.set(key, part.slice(eq + 1));
  }
  const view = parseView(seen.get('map') ?? '');
  const trip = parseId(seen.get('trip') ?? '');
  const stop = trip === null ? parseId(seen.get('stop') ?? '') : null;
  return { view, trip, stop, follow: trip !== null && seen.get('follow') === '1' };
}
