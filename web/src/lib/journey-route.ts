import type * as maplibregl from 'maplibre-gl';
import { Geolocator, fetchShapes, journeyGeometry, type GeoState, type Journey, type LatLon, type TripShape } from './journey';
import { JourneyLayer } from './journey-layer';

export type Destination = { id: string; name: string };
/** What JourneyPanel needs: where to, from where (null until the position is known) and what the browser said about it. */
export type RouteState = { destination: Destination; origin: LatLon | null; geo: GeoState['status'] };

/**
 * A route request from start to end, for App.svelte: `open` a destination (asking the browser for the position unless
 * one is given), hand each journey the panel shows to `show` to have it drawn, `close` when done. `onState` hears the
 * panel's props, or null when no route is open.
 */
export class Route {
  private layer: JourneyLayer;
  private geo: Geolocator;
  private state: RouteState | null = null;
  private shown: Journey | null = null;
  private shapes = new Map<string, TripShape>();
  private ctl: AbortController | undefined;
  private asking = false; // the origin is to come from the browser

  constructor(
    map: maplibregl.Map,
    private onState: (s: RouteState | null) => void,
    private reducedMotion: () => boolean = () => false,
    geolocation?: Geolocation | null,
  ) {
    this.layer = new JourneyLayer(map);
    this.geo = new Geolocator(geolocation, (s) => this.located(s));
  }

  /** Opens a route to `destination`. With `origin` the journey starts there; without, the browser is asked where the
   *  user is, so call this from the user's own action ("Route here"). */
  open(destination: Destination, origin?: LatLon): void {
    this.draw(null);
    this.set({ destination, origin: origin ?? null, geo: origin ? 'located' : 'locating' });
    this.layer.here(origin ?? null);
    this.asking = !origin;
    if (!origin) void this.geo.locate();
  }

  /** Asks the browser for the position again (after a refusal or a failure). */
  locate(): void {
    if (!this.state) return;
    this.asking = true;
    void this.geo.locate();
  }

  close(): void {
    this.draw(null);
    this.layer.here(null);
    this.set(null);
  }

  /** Draws the journey the panel shows (null: none) and moves the camera to it; rides are straight lines until their
   *  trips' paths have loaded. */
  show(j: Journey | null): void {
    if (j === this.shown) return;
    this.draw(j);
    if (!j) return;
    const first = journeyGeometry(j, (id) => this.shapes.get(id));
    this.layer.fit(first, viewPadding(), !this.reducedMotion());
    const ctl = (this.ctl = new AbortController());
    void fetchShapes(j, undefined, ctl.signal).then((shapes) => {
      if (ctl.signal.aborted || this.shown !== j) return;
      for (const [id, s] of shapes) this.shapes.set(id, s);
      const real = journeyGeometry(j, (id) => this.shapes.get(id));
      this.layer.show(real);
      // a path that swings outside the straight lines the camera was fitted to: fit again
      if (outside(real.bounds, first.bounds)) this.layer.fit(real, viewPadding(), !this.reducedMotion());
    });
  }

  /** What is on the map (the debug hook's `journey()`). */
  drawn(): ReturnType<JourneyLayer['drawn']> {
    return this.layer.drawn();
  }

  destroy(): void {
    this.ctl?.abort();
    this.layer.destroy();
  }

  private draw(j: Journey | null): void {
    this.ctl?.abort();
    this.shown = j;
    this.layer.show(j ? journeyGeometry(j, (id) => this.shapes.get(id)) : null);
  }

  private set(s: RouteState | null): void {
    this.state = s;
    this.onState(s);
  }

  private located(s: GeoState): void {
    if (!this.state || !this.asking) return; // closed, or given an origin, while the browser was asking
    const origin = s.status === 'located' ? s.position : null;
    this.layer.here(origin);
    this.set({ ...this.state, origin, geo: s.status });
  }
}

/** Whether box `a` reaches outside box `b` (west, south, east, north) by more than a twentieth of `b`'s size. */
function outside(a: [number, number, number, number], b: [number, number, number, number]): boolean {
  const dx = (b[2] - b[0]) / 20;
  const dy = (b[3] - b[1]) / 20;
  return a[0] < b[0] - dx || a[1] < b[1] - dy || a[2] > b[2] + dx || a[3] > b[3] + dy;
}

/** Room to leave around a fitted journey: the panel (a right drawer from 640 px, a bottom sheet under), the map's
 *  controls and the status strip. */
function viewPadding(): { top: number; right: number; bottom: number; left: number } {
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const edge = 3 * rem;
  if (window.innerWidth >= 40 * rem) return { top: edge, right: 20 * rem + edge, bottom: edge, left: edge };
  return { top: edge, right: edge, bottom: Math.min(24 * rem, 0.55 * window.innerHeight) + edge, left: edge };
}
