import { M_PER_DEG_LAT } from './geo';
import { GEO_WHY, Geolocator, type GeoEnv, type GeoState, type LatLon } from './journey';

/** What `UserPosition` needs of the page beyond `GeoEnv`: whether it is hidden, and when that changes. */
export type PositionEnv = GeoEnv & {
  page?: {
    hidden: boolean;
    addEventListener(type: 'visibilitychange', fn: () => void): void;
    removeEventListener(type: 'visibilitychange', fn: () => void): void;
  } | null;
};

// Following the device is the part that lasts, so it is the cheap kind: no GPS asked for, and a fix up to half a
// minute old will do. The first fix (Geolocator) is the precise one; this keeps it from going stale.
const WATCH: PositionOptions = { enableHighAccuracy: false, maximumAge: 30_000 };

/**
 * Where the user is: the one answer for the dot on the map, the locate button and a route's start. `locate` asks the
 * browser (which may prompt); once a first fix is in, the device is followed with `watchPosition` until the permission
 * goes, and not while the page is hidden. Listeners hear every state.
 */
export class UserPosition {
  state: GeoState = { status: 'idle' };
  private listeners = new Set<(s: GeoState) => void>();
  private locator: Geolocator;
  private geo: Geolocation | null;
  private permissions: Pick<Permissions, 'query'> | null;
  private page: NonNullable<PositionEnv['page']> | null;
  private following = false; // a fix is in: the device is to be followed whenever the page shows
  private watch: number | undefined;

  constructor(geo: Geolocation | null | undefined = typeof navigator === 'undefined' ? null : navigator.geolocation, env: PositionEnv = {}) {
    this.geo = geo ?? null;
    this.permissions = env.permissions !== undefined ? env.permissions : typeof navigator === 'undefined' ? null : (navigator.permissions ?? null);
    this.page = env.page !== undefined ? env.page : typeof document === 'undefined' ? null : document;
    this.locator = new Geolocator(geo, (s) => this.heard(s), { secure: env.secure, permissions: this.permissions });
    this.page?.addEventListener('visibilitychange', this.shown);
  }

  /** Hears every state from now on; returns how to stop. */
  listen(fn: (s: GeoState) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  /** The position, asking the browser unless it is already followed. May prompt: call it where a prompt is expected.
   *  Never rejects. */
  locate(): Promise<GeoState> {
    if (this.state.status === 'located') return Promise.resolve(this.set(this.state)); // said again, for whoever asked
    return this.locator.locate();
  }

  /** `locate`, but only when the browser says the permission is already granted, so that nothing is ever prompted.
   *  Where that cannot be known, nothing is asked. */
  async locateIfGranted(): Promise<GeoState> {
    try {
      const p = await this.permissions?.query({ name: 'geolocation' });
      if (p?.state === 'granted') return await this.locate();
    } catch {
      // no answer: do not ask
    }
    return this.state;
  }

  destroy(): void {
    this.following = false;
    this.unwatch();
    this.listeners.clear();
    this.page?.removeEventListener('visibilitychange', this.shown);
  }

  private set(s: GeoState): GeoState {
    this.state = s;
    for (const fn of [...this.listeners]) fn(s);
    return s;
  }

  /** The Geolocator's word on the first fix. */
  private heard(s: GeoState): void {
    this.following = s.status === 'located';
    this.set(s);
    if (this.following) this.follow();
  }

  private follow(): void {
    if (!this.following || this.watch !== undefined || this.page?.hidden || !this.geo?.watchPosition) return;
    this.watch = this.geo.watchPosition(
      (p) => {
        if (this.following) this.set({ status: 'located', position: { lat: p.coords.latitude, lon: p.coords.longitude }, accuracy: p.coords.accuracy });
      },
      (e) => {
        // a lost signal passes, and the last fix stays; a permission taken back does not
        if (e.code !== e.PERMISSION_DENIED) return;
        this.following = false;
        this.unwatch();
        this.set({ status: 'denied' });
      },
      WATCH,
    );
  }

  private unwatch(): void {
    if (this.watch === undefined) return;
    this.geo?.clearWatch(this.watch);
    this.watch = undefined;
  }

  // A hidden page has no map to move a dot on: the watch, and the radio it keeps awake, stop until it shows again.
  private shown = (): void => {
    if (this.page?.hidden) this.unwatch();
    else this.follow();
  };
}

// The area the app has something to show in: Switzerland and what its feeds reach of its neighbours, generously.
const AREA = { west: 5.5, east: 11, south: 45.3, north: 48.3 };
/** Whether a position is where the map has vehicles: outside, the dot is shown but the map does not go there. */
export const inArea = (p: LatLon): boolean => p.lon >= AREA.west && p.lon <= AREA.east && p.lat >= AREA.south && p.lat <= AREA.north;

/** A closed ring of [lon, lat] `metres` around `at`: the accuracy circle, as a polygon the map can tilt. */
export function accuracyRing(at: LatLon, metres: number, steps = 48): [number, number][] {
  const perLon = M_PER_DEG_LAT * Math.cos((at.lat * Math.PI) / 180);
  const ring: [number, number][] = [];
  for (let i = 0; i < steps; i++) {
    const a = (2 * Math.PI * i) / steps;
    ring.push([at.lon + (metres * Math.sin(a)) / perLon, at.lat + (metres * Math.cos(a)) / M_PER_DEG_LAT]);
  }
  ring.push(ring[0]);
  return ring;
}

/** The locate button's four looks. */
export type LocateState = 'off' | 'locating' | 'on' | 'error';
export const locateState = (s: GeoState['status']): LocateState =>
  s === 'idle' ? 'off' : s === 'locating' ? 'locating' : s === 'located' ? 'on' : 'error';

/** The locate button's name and tooltip: what a click does, or why there is no position (the journey panel's words). */
export const LOCATE_LABEL: Record<GeoState['status'], string> = {
  idle: 'Go to my position',
  locating: 'Finding your position…',
  located: 'Go to my position',
  denied: `${GEO_WHY.denied} Allow location for this site, and for the browser itself in the system settings.`,
  blocked: GEO_WHY.blocked,
  insecure: GEO_WHY.insecure,
  unavailable: GEO_WHY.unavailable,
  failed: `${GEO_WHY.failed} Click to try again.`,
};
