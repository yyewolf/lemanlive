import { fetchShapes, journeyGeometry, type GeoState, type Journey, type LatLon, type TripShape } from './journey';
import type { JourneyLayer } from './journey-layer';
import { UserPosition } from './user-position';

export type Destination = { id: string; /** empty while a linked route's stop is being looked up */ name: string };
/** Where the start came from: the browser's position, or a point the user chose (on the map, or in a link). */
export type Source = 'browser' | 'chosen';
/** What JourneyPanel needs: where to, from where (null while there is no start) and how that start stands. */
export type RouteState = {
  destination: Destination;
  origin: LatLon | null;
  source: Source | null;
  /** What the browser last said about the user's position; `idle` when it was not asked for this start. */
  geo: GeoState['status'];
  /** The next click on the map sets the start. */
  picking: boolean;
};
/** What the hash keeps of a route (see hash.ts). */
export type RouteLink = { to: string; from: LatLon | null };
/** The part of JourneyLayer a route draws with. */
export type RouteLayer = Pick<JourneyLayer, 'show' | 'here' | 'picking' | 'fit' | 'drawn' | 'destroy'>;


/**
 * A route request from start to end, for App.svelte: `open` a destination, hand each journey the panel shows to `show`
 * to have it drawn, `close` when done. `onState` hears the panel's props, or null when no route is open.
 *
 * The start is the user's position (`locate`) or a point the user clicks on the map (`pick`, then `takeClick`). The
 * position is the app's one `UserPosition`, which also draws the dot on the map: when it is known a route starts there at
 * once, unless the user chose a start on the map, which stays the start of later routes until they ask for their
 * position again. Only a chosen start has a marker of the route's own. The browser is only ever asked from `open` and
 * `locate`, which the user's own click calls. `restore`, which a link calls, asks only when that cannot prompt.
 */
export class Route {
  private geo: UserPosition;
  private unlisten: () => void;
  private state: RouteState | null = null;
  private shown: Journey | null = null;
  private shapes = new Map<string, TripShape>();
  private ctl: AbortController | undefined;
  private asking = false; // the browser's answer, when it comes, is the start
  private last: { origin: LatLon; source: Source } | null = null;
  private reducedMotion: () => boolean;
  private nameOf: (id: string) => Promise<string | null>;

  constructor(
    private layer: RouteLayer,
    private onState: (s: RouteState | null) => void,
    deps: {
      reducedMotion?: () => boolean;
      /** The app's position; one of the route's own without it. */
      position?: UserPosition;
      /** A stop's name by its id, null when there is no such stop: for a route opened from a link. */
      nameOf?: (id: string) => Promise<string | null>;
    } = {},
  ) {
    this.reducedMotion = deps.reducedMotion ?? (() => false);
    this.nameOf = deps.nameOf ?? (async (id) => id);
    this.geo = deps.position ?? new UserPosition();
    this.unlisten = this.geo.listen((s) => this.located(s));
  }

  /** Opens a route to `destination`: from `origin` when given, else from a start chosen earlier, else from the user's
   *  position. When that is not known yet the browser is asked, so call this from the user's own action ("Route here"). */
  open(destination: Destination, origin?: LatLon): void {
    this.begin(destination, origin ?? null);
    if (this.state && !this.state.origin) this.locate();
  }

  /** Opens the route a link describes. Unlike `open` it never asks the browser: a page must not prompt on load. Without
   *  a start (and none remembered) the route waits for the user to choose one. */
  restore(to: string, from: LatLon | null): void {
    const s = this.state;
    if (s && s.destination.id === to) {
      // the link the page wrote itself, or the same route with another start typed in
      const same = !from || (s.origin !== null && near(s.origin, from));
      if (!same) this.start(from, 'chosen');
      return;
    }
    this.begin({ id: to, name: '' }, from);
    // A reload of a route from the user's position: where the permission is already granted the browser answers
    // without a prompt, so the route starts where it did. Otherwise nothing is asked.
    if (this.state && !this.state.origin) {
      this.asking = true;
      void this.geo.locateIfGranted();
    }
    this.nameOf(to).then(
      (name) => {
        if (this.state?.destination.id !== to || this.state.destination.name !== '') return; // another route since
        if (name === null) this.close();
        else this.set({ ...this.state, destination: { id: to, name } });
      },
      () => {}, // the panel says what it can without the name
    );
  }

  /** Asks the browser for the position (again): "Find my position". */
  locate(): void {
    if (!this.state) return;
    this.asking = true;
    void this.geo.locate();
    // a request already under way does not announce itself a second time
    if (this.geo.state.status === 'locating' && this.state.geo !== 'locating') this.set({ ...this.state, geo: 'locating' });
  }

  /** "Choose on the map": the next click on the map is the start (see `takeClick`). */
  pick(): void {
    if (!this.state || this.state.picking) return;
    this.layer.picking(true);
    this.set({ ...this.state, picking: true });
  }

  cancelPick(): void {
    if (!this.state?.picking) return;
    this.layer.picking(false);
    this.set({ ...this.state, picking: false });
  }

  /** A click on the map. True when it was taken as the start: the map must then do nothing else with it. */
  takeClick(at: LatLon): boolean {
    if (!this.state?.picking) return false;
    this.start(at, 'chosen');
    return true;
  }

  /** What a link to this route holds, null when none is open. Only a start the user chose is in it: where the browser
   *  found the user is not for the URL. */
  link(): RouteLink | null {
    const s = this.state;
    return s && { to: s.destination.id, from: s.source === 'chosen' ? s.origin : null };
  }

  close(): void {
    if (!this.state) return;
    this.asking = false;
    this.draw(null);
    this.layer.here(null);
    this.layer.picking(false);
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
    this.unlisten();
    this.ctl?.abort();
    this.layer.destroy();
  }

  /** A fresh route to `destination`, from `origin` (a chosen point), else from the remembered start, else from nowhere yet. */
  private begin(destination: Destination, origin: LatLon | null): void {
    this.draw(null);
    this.asking = false;
    this.layer.picking(false);
    if (origin) this.last = { origin, source: 'chosen' };
    // a chosen start stays; else where the user is now, which is newer than where a route last found them
    const live = this.geo.state;
    const from = this.last?.source !== 'chosen' && live.status === 'located' ? { origin: live.position, source: 'browser' as const } : this.last;
    this.mark(from?.origin ?? null, from?.source ?? null);
    this.set({
      destination,
      origin: from?.origin ?? null,
      source: from?.source ?? null,
      geo: from?.source === 'browser' ? 'located' : 'idle',
      picking: false,
    });
  }

  /** Sets the start of the open route, and ends choosing. */
  private start(origin: LatLon, source: Source): void {
    if (!this.state) return;
    this.asking = false; // a late answer from the browser must not replace it
    this.last = { origin, source };
    this.mark(origin, source);
    this.layer.picking(false);
    this.set({ ...this.state, origin, source, geo: source === 'browser' ? 'located' : 'idle', picking: false });
  }

  /** The route's own marker, for a chosen start only: the user's position has its dot already (see PositionLayer). */
  private mark(origin: LatLon | null, source: Source | null): void {
    this.layer.here(source === 'chosen' ? origin : null);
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
    if (!this.state || !this.asking) return; // closed, or given a start, while the browser was asking
    if (s.status === 'located') {
      // the user may still be choosing on the map: the route is planned from here meanwhile, and their click still counts
      const picking = this.state.picking;
      this.start(s.position, 'browser');
      if (picking) this.pick();
      return;
    }
    if (s.status !== 'locating') this.asking = false;
    // no position: a start the route already has stays, with the reason shown beside it
    this.set({ ...this.state, geo: s.status });
  }
}

/** The same point, to the metre a link keeps. */
const near = (a: LatLon, b: LatLon): boolean => Math.abs(a.lat - b.lat) < 1e-5 && Math.abs(a.lon - b.lon) < 1e-5;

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
