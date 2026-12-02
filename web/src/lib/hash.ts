/** The shareable part of the app's state, kept in the URL hash: `#map=zoom/lat/lon/bearing/pitch&trip=<id>&follow=1`. */
export type View = { zoom: number; lat: number; lon: number; bearing: number; pitch: number };
export type Scene = { view: View | null; trip: string | null; follow: boolean };

// The map's own limits: maxZoom 22, maxPitch 60, Web Mercator latitude.
const MAX_ZOOM = 22;
const MAX_LAT = 85;
const MAX_PITCH = 60;
const MAX_TRIP_LENGTH = 300;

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
    parts.push(`map=${fixed(v.zoom, 2)}/${fixed(v.lat, 4)}/${fixed(v.lon, 4)}/${whole(v.bearing)}/${whole(v.pitch)}`);
  }
  if (s.trip !== null) {
    parts.push(`trip=${encodeURIComponent(s.trip)}`);
    if (s.follow) parts.push('follow=1');
  }
  return parts.length ? `#${parts.join('&')}` : '';
}

function parseView(v: string): View | null {
  const p = v.split('/');
  if (p.length !== 5 || !p.every((x) => NUMBER.test(x))) return null;
  const [zoom, lat, lon, bearing, pitch] = p.map(Number);
  if (zoom < 0 || zoom > MAX_ZOOM || Math.abs(lat) > MAX_LAT || Math.abs(lon) > 180) return null;
  if (Math.abs(bearing) > 360 || pitch < 0 || pitch > MAX_PITCH) return null;
  return { zoom, lat, lon, bearing, pitch };
}

function parseTrip(v: string): string | null {
  try {
    const id = decodeURIComponent(v);
    return id === '' || id.length > MAX_TRIP_LENGTH || /[\u0000-\u001f\u007f]/.test(id) ? null : id;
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
  const trip = parseTrip(seen.get('trip') ?? '');
  return { view, trip, follow: trip !== null && seen.get('follow') === '1' };
}
