// Journey planning on the client: the /api/journeys client and its types, the text the panel shows, the geometry the
// map draws, and the browser's position. Everything here is pure or takes its dependencies as arguments; the map layer
// is in journey-layer.ts and the panel in JourneyPanel.svelte.
import { fetchTrip, type TripDetail } from './api';
import type { components } from './api-types';
import { tripTitle } from './detail';
import { contrast, vehicleColor, type Rgb } from './palette';
import { decodePolyline } from './polyline';

type Schemas = components['schemas'];

export type LatLon = { lat: number; lon: number };
/** An end of a leg: a stop, or the origin (no `id`, empty `name`). */
export type Place = Schemas['PlaceDTO'];
/** The vehicle of a ride leg; `board` and `alight` index the trip's stops as `/api/trips/{id}` lists them. */
export type LegTrip = Schemas['LegTripDTO'];
type LegBase = { from: Place; to: Place; /** unix seconds, scheduled */ dep: number; arr: number };
export type WalkLeg = LegBase & { kind: 'walk'; /** straight line */ metres: number; seconds: number };
export type RideLeg = LegBase & { kind: 'ride'; trip: LegTrip };
export type Leg = WalkLeg | RideLeg;
export type Journey = { dep: number; arr: number; changes: number; legs: Leg[] };
/** The earliest arrival first, then later departures; `journeys` is empty when there is no route in the next 24 hours. */
export type Journeys = { now: number; at: number; from: Place; to: Place; journeys: Journey[] };

/** Why no journeys came back: the stop id is not in the timetable, no stop lies near the origin, the request was
 *  malformed, or the server or the network failed. */
export type JourneyErrorKind = 'unknown-stop' | 'no-stop-near' | 'invalid' | 'failed';
export class JourneyError extends Error {
  constructor(
    readonly kind: JourneyErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'JourneyError';
  }
}

const isAbort = (e: unknown) => e instanceof DOMException && e.name === 'AbortError';

/** Plans journeys from a position to a stop (any platform of its station counts), leaving at `at` or, without it, now
 *  by the server's clock. Throws a `JourneyError`; an abort is rethrown as it is. */
export async function fetchJourneys(from: LatLon, toStopId: string, opts: { at?: Date; signal?: AbortSignal } = {}): Promise<Journeys> {
  const q = new URLSearchParams({ from: `${from.lat},${from.lon}`, to: toStopId });
  if (opts.at) q.set('at', opts.at.toISOString());
  let res: Response;
  try {
    res = await fetch(`/api/journeys?${q}`, { signal: opts.signal });
  } catch (e) {
    if (isAbort(e)) throw e;
    throw new JourneyError('failed', String(e));
  }
  if (!res.ok) {
    const detail = await res.json().then(
      (b: { detail?: string }) => b.detail ?? '',
      () => '',
    );
    const kind: JourneyErrorKind =
      res.status === 404 ? 'unknown-stop' : res.status === 422 ? (detail.includes('no stop within') ? 'no-stop-near' : 'invalid') : 'failed';
    throw new JourneyError(kind, detail || `HTTP ${res.status}`);
  }
  const body = (await res.json()) as Schemas['JourneysResponse'];
  return {
    now: body.now,
    at: body.at,
    from: body.from,
    to: body.to,
    journeys: (body.journeys ?? []).map((j) => ({ dep: j.dep, arr: j.arr, changes: j.changes, legs: (j.legs ?? []) as Leg[] })),
  };
}

// ---- text ----

const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Zurich', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** "HH:MM" in Swiss time for unix seconds. */
export const clockTime = (sec: number): string => clock.format(sec * 1000);

/** "6 min", "1 h", "1 h 05 min": whole minutes, at least one. */
export function durationText(sec: number): string {
  const m = Math.max(1, Math.round(sec / 60));
  if (m < 60) return `${m} min`;
  const rest = m % 60;
  return rest === 0 ? `${m / 60} h` : `${Math.floor(m / 60)} h ${String(rest).padStart(2, '0')} min`;
}

/** "350 m" to the nearest 10 m, "1.2 km" from a kilometre on. */
export function distanceText(metres: number): string {
  const m = Math.max(10, Math.round(metres / 10) * 10);
  return m < 1000 ? `${m} m` : `${(metres / 1000).toFixed(1)} km`;
}

export function changesText(j: Journey): string {
  if (!j.legs.some((l) => l.kind === 'ride')) return 'On foot';
  return j.changes === 0 ? 'Direct' : j.changes === 1 ? '1 change' : `${j.changes} changes`;
}

/** "+3 min" or "−2 min"; empty under a minute or without real-time data. */
export function delayText(sec: number | undefined): string {
  const m = Math.round((sec ?? 0) / 60);
  return m === 0 ? '' : m > 0 ? `+${m} min` : `−${-m} min`;
}

const civil = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Zurich', year: 'numeric', month: '2-digit', day: '2-digit' });
/** The Swiss calendar day of unix seconds, as a day number. */
const dayNumber = (sec: number): number => {
  const [y, m, d] = civil.format(sec * 1000).split('-').map(Number);
  return Date.UTC(y, m - 1, d) / 86_400_000;
};

/** How many calendar days (Swiss time) `sec` falls after the day of `ref`; never negative. */
export const dayOffset = (sec: number, ref: number): number => Math.max(0, Math.round(dayNumber(sec) - dayNumber(ref)));

/** What to show beside a time that falls on a later day than the one asked for: "+1" to see, "next day" to hear. */
export function dayMark(days: number): { text: string; label: string } | null {
  if (days <= 0) return null;
  return { text: `+${days}`, label: days === 1 ? 'next day' : `${days} days later` };
}

export type Summary = {
  /** "08:02 – 08:44" */
  times: string;
  dep: string;
  arr: string;
  /** calendar days after the asked time's day (see `dayOffset`); 0 on the same day */
  depDay: number;
  arrDay: number;
  duration: string;
  changes: string;
};

/** `at` is the asked departure time (unix seconds) the day marks count from; the journey's own departure without it. */
export function journeySummary(j: Journey, at: number = j.dep): Summary {
  const dep = clockTime(j.dep);
  const arr = clockTime(j.arr);
  return {
    times: `${dep} – ${arr}`,
    dep,
    arr,
    depDay: dayOffset(j.dep, at),
    arrDay: dayOffset(j.arr, at),
    duration: durationText(j.arr - j.dep),
    changes: changesText(j),
  };
}

const css = (c: Rgb) => `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];

/** The line's colour as the map draws it, by the one colour rule in palette.ts. */
export function legColor(t: LegTrip): Rgb {
  return vehicleColor({ color: t.color, mode: t.mode, line: t.line, category: t.category, operator: t.operator });
}

export type RowStop = { time: string; /** days after the asked day */ day: number; name: string; /** "+2 min", or empty */ delay: string };
export type PanelRow =
  | { kind: 'walk'; title: string; detail: string }
  | { kind: 'change'; title: string }
  | {
      kind: 'ride';
      tripId: string;
      title: string;
      headsign: string;
      board: RowStop;
      alight: RowStop;
      /** "Non-stop", "1 stop", "4 stops": the calls between boarding and alighting */
      stops: string;
      /** the line's colour and the ink (black or white) that reads on it, as CSS colours */
      color: string;
      ink: string;
    }
  | { kind: 'arrive'; time: string; day: number; name: string };

/** A walk between two rides this short (same station, platforms a few metres apart) reads as a plain change. */
const PLATFORM_WALK = { seconds: 60, metres: 50 };

/** The rows of the panel for one journey: walks, rides, the changes between rides and the arrival at `destination`. */
export function legRows(j: Journey, destination: string, at: number = j.dep): PanelRow[] {
  const rows: PanelRow[] = [];
  let lastRide: RideLeg | undefined;
  j.legs.forEach((l, i) => {
    const next = j.legs[i + 1];
    if (l.kind === 'walk') {
      const between = lastRide !== undefined && next?.kind === 'ride';
      if (between && l.seconds < PLATFORM_WALK.seconds && l.metres < PLATFORM_WALK.metres) return; // the ride's change row covers it
      const target = l.to.name || destination;
      rows.push({
        kind: 'walk',
        // a change on foot: the time between the two rides, as any other change shows; the walk is the detail
        title: between ? `Change · ${durationText((next as RideLeg).dep - lastRide!.arr)}` : `Walk ${durationText(l.seconds)}`,
        detail: `${between ? `Walk ${durationText(l.seconds)}, ` : ''}${distanceText(l.metres)} to ${target}`,
      });
      return;
    }
    const before = j.legs[i - 1];
    if (lastRide && !(before?.kind === 'walk' && rows[rows.length - 1]?.kind === 'walk')) {
      rows.push({ kind: 'change', title: `Change · ${durationText(l.dep - lastRide.arr)}` });
    }
    const t = l.trip;
    const rgb = legColor(t);
    rows.push({
      kind: 'ride',
      tripId: t.id,
      title: tripTitle(t.category, t.line),
      headsign: t.headsign,
      board: { time: clockTime(l.dep), day: dayOffset(l.dep, at), name: l.from.name, delay: delayText(t.depDelay) },
      alight: { time: clockTime(l.arr), day: dayOffset(l.arr, at), name: l.to.name, delay: delayText(t.arrDelay) },
      stops: t.stops === 0 ? 'Non-stop' : t.stops === 1 ? '1 stop' : `${t.stops} stops`,
      color: css(rgb),
      ink: contrast(WHITE, rgb) >= contrast(BLACK, rgb) ? '#fff' : '#000',
    });
    lastRide = l;
  });
  rows.push({ kind: 'arrive', time: clockTime(j.arr), day: dayOffset(j.arr, at), name: destination });
  return rows;
}

// ---- geometry ----

type Point = [number, number]; // lon, lat

/** What a ride needs of its trip to be drawn: the decoded path and, per stop, [arr, dep, metres along the path]. */
export type TripShape = { path: Point[]; stops: [number, number, number][] };
export type JourneyGeometry = {
  rides: { tripId: string; color: Rgb; path: Point[] }[];
  walks: Point[][];
  /** west, south, east, north of everything drawn */
  bounds: [number, number, number, number];
};

const EARTH_RADIUS = 6371008.8; // metres, same as the server and path.ts
const RAD = Math.PI / 180;
function haversine(a: Point, b: Point): number {
  const dLat = (b[1] - a[1]) * RAD;
  const dLon = (b[0] - a[0]) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS * Math.asin(Math.sqrt(h));
}

/** The part of a polyline between `from` and `to` metres along it (clamped to the path), ends interpolated. Always two
 *  points or more for a non-empty path. */
export function slicePath(points: Point[], from: number, to: number): Point[] {
  const n = points.length;
  if (n === 0) return [];
  const cum = new Float64Array(n);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + haversine(points[i - 1], points[i]);
  const lo = Math.min(Math.max(from, 0), cum[n - 1]);
  const hi = Math.min(Math.max(to, lo), cum[n - 1]);
  const at = (d: number): Point => {
    let i = 0;
    while (i < n - 2 && cum[i + 1] <= d) i++;
    if (n === 1) return [points[0][0], points[0][1]];
    const seg = cum[i + 1] - cum[i];
    const f = seg > 0 ? Math.min(1, (d - cum[i]) / seg) : 0;
    return [points[i][0] + f * (points[i + 1][0] - points[i][0]), points[i][1] + f * (points[i + 1][1] - points[i][1])];
  };
  const out: Point[] = [at(lo)];
  for (let i = 0; i < n; i++) if (cum[i] > lo && cum[i] < hi) out.push(points[i]);
  out.push(at(hi));
  return out;
}

/**
 * What to draw for a journey: each ride along its trip's path between the stops where the passenger boards and
 * alights, each walk as a straight line. `shapeOf` gives a trip's path when it is known (see `fetchShapes`); until
 * then, or when the path does not fit the leg, the ride is a straight line between its two stops.
 */
export function journeyGeometry(j: Journey, shapeOf: (tripId: string) => TripShape | undefined): JourneyGeometry {
  const g: JourneyGeometry = { rides: [], walks: [], bounds: [Infinity, Infinity, -Infinity, -Infinity] };
  const grow = (path: Point[]) => {
    for (const p of path) {
      g.bounds[0] = Math.min(g.bounds[0], p[0]);
      g.bounds[1] = Math.min(g.bounds[1], p[1]);
      g.bounds[2] = Math.max(g.bounds[2], p[0]);
      g.bounds[3] = Math.max(g.bounds[3], p[1]);
    }
  };
  for (const l of j.legs) {
    const straight: Point[] = [
      [l.from.lon, l.from.lat],
      [l.to.lon, l.to.lat],
    ];
    if (l.kind === 'walk') {
      g.walks.push(straight);
      grow(straight);
      continue;
    }
    const shape = shapeOf(l.trip.id);
    const a = shape?.stops[l.trip.board];
    const b = shape?.stops[l.trip.alight];
    const path = shape && a && b && shape.path.length >= 2 && b[2] >= a[2] ? slicePath(shape.path, a[2], b[2]) : straight;
    g.rides.push({ tripId: l.trip.id, color: legColor(l.trip), path });
    grow(path);
  }
  return g;
}

type LineFeature = { type: 'Feature'; properties: Record<string, string>; geometry: { type: 'LineString'; coordinates: Point[] } };

/** The geometry as GeoJSON lines for the map layer: a ride has the properties kind "ride", tripId and a CSS color; a walk has kind "walk". */
export function journeyFeatures(g: JourneyGeometry | null): { type: 'FeatureCollection'; features: LineFeature[] } {
  const line = (properties: Record<string, string>, coordinates: Point[]): LineFeature => ({
    type: 'Feature',
    properties,
    geometry: { type: 'LineString', coordinates },
  });
  return {
    type: 'FeatureCollection',
    features: g ? [...g.rides.map((r) => line({ kind: 'ride', tripId: r.tripId, color: css(r.color) }, r.path)), ...g.walks.map((w) => line({ kind: 'walk' }, w))] : [],
  };
}

/** Loads the path of every trip a journey rides, each once. A trip that cannot be loaded is left out: its leg is then
 *  drawn straight. */
export async function fetchShapes(
  j: Journey,
  load: (id: string, signal?: AbortSignal) => Promise<TripDetail | null> = fetchTrip,
  signal?: AbortSignal,
): Promise<Map<string, TripShape>> {
  const ids = [...new Set(j.legs.flatMap((l) => (l.kind === 'ride' ? [l.trip.id] : [])))];
  const shapes = new Map<string, TripShape>();
  await Promise.all(
    ids.map(async (id) => {
      try {
        const d = await load(id, signal);
        if (d?.path) shapes.set(id, { path: decodePolyline(d.path), stops: d.stops });
      } catch {
        // drawn straight
      }
    }),
  );
  return shapes;
}

// ---- the browser's position ----

export type GeoState =
  | { status: 'idle' } // never asked
  | { status: 'unavailable' } // the browser has no geolocation
  | { status: 'insecure' } // the page is not on https or localhost: browsers refuse there, without a prompt
  | { status: 'locating' }
  | { status: 'denied' } // refused: by the user just now, or by the browser or the system without asking
  | { status: 'blocked' } // refused, and the browser says the site is blocked in its settings
  | { status: 'failed' } // no fix: timed out, or the position is not available
  | { status: 'located'; position: LatLon; /** metres */ accuracy: number };

/** Why there is no position, in the user's words: one sentence each, for the journey panel and the locate button. */
export const GEO_WHY = {
  denied: 'The browser did not share your position.',
  blocked: "Location is blocked for this site in the browser's settings.",
  insecure: 'Browsers only share your position with pages opened over https or on localhost, and this page is not.',
  unavailable: 'This browser cannot tell your position.',
  failed: 'Your position could not be found.',
} as const;

/** What the Geolocator needs to know of the page, read from the browser when left out. */
export type GeoEnv = {
  /** `window.isSecureContext`; only an explicit false stops the request */
  secure?: boolean;
  /** `navigator.permissions`, or null where there is none */
  permissions?: Pick<Permissions, 'query'> | null;
};

// A first, precise request: a phone's GPS answers it well. A computer without one (Firefox on Linux asks a network
// service, which is slow or fails) often does not, so a second request takes any coarse fix, up to ten minutes old.
const PRECISE: PositionOptions = { enableHighAccuracy: true, timeout: 10_000, maximumAge: 30_000 };
const COARSE: PositionOptions = { enableHighAccuracy: false, timeout: 20_000, maximumAge: 10 * 60_000 };

/**
 * The browser's position, asked for only when `locate` is called: call it from the user's request for a route, never on
 * load, so the permission prompt has a reason the user can see. `onchange` hears every state.
 */
export class Geolocator {
  state: GeoState = { status: 'idle' };
  private pending: Promise<GeoState> | undefined;
  private secure: boolean;
  private permissions: Pick<Permissions, 'query'> | null;

  constructor(
    private geo: Geolocation | null | undefined = typeof navigator === 'undefined' ? null : navigator.geolocation,
    private onchange: (s: GeoState) => void = () => {},
    env: GeoEnv = {},
  ) {
    this.secure = env.secure ?? (typeof window === 'undefined' ? true : window.isSecureContext !== false);
    this.permissions = env.permissions !== undefined ? env.permissions : typeof navigator === 'undefined' ? null : (navigator.permissions ?? null);
  }

  private set(s: GeoState): GeoState {
    this.state = s;
    this.onchange(s);
    return s;
  }

  /** Asks the browser; callers during the request share its answer. Never rejects. */
  locate(): Promise<GeoState> {
    if (this.pending) return this.pending;
    // checked first: on such a page the API is there but every request is refused, in Chromium without any prompt
    if (!this.secure) return Promise.resolve(this.set({ status: 'insecure' }));
    if (!this.geo) return Promise.resolve(this.set({ status: 'unavailable' }));
    const geo = this.geo;
    this.set({ status: 'locating' });
    this.pending = new Promise<GeoState>((resolve) => {
      const found = (p: GeolocationPosition) =>
        resolve(this.set({ status: 'located', position: { lat: p.coords.latitude, lon: p.coords.longitude }, accuracy: p.coords.accuracy }));
      const refusedOr = (e: GeolocationPositionError, otherwise: () => void) => {
        if (e.code === e.PERMISSION_DENIED) void this.refusal().then((status) => resolve(this.set({ status })));
        else otherwise();
      };
      geo.getCurrentPosition(
        found,
        (e) =>
          refusedOr(e, () =>
            geo.getCurrentPosition(found, (e2) => refusedOr(e2, () => resolve(this.set({ status: 'failed' }))), COARSE),
          ),
        PRECISE,
      );
    }).finally(() => (this.pending = undefined));
    return this.pending;
  }

  /** After a refusal: `blocked` when the browser says the site is denied in its settings, else `denied`. Browsers differ
   *  here (Firefox keeps "prompt" unless the refusal was remembered), so this only sharpens the message. */
  private async refusal(): Promise<'denied' | 'blocked'> {
    try {
      const p = await this.permissions?.query({ name: 'geolocation' });
      return p?.state === 'denied' ? 'blocked' : 'denied';
    } catch {
      return 'denied';
    }
  }
}
