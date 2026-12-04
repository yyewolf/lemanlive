import type { Box, FeedStatus, StreamHandlers, TripDTO, TripsResponse } from './api';
import { vehicleColor, type Rgb } from './palette';
import { dimsFor, placeOnPath, trainLength, type Dims } from './chain';
import { dimsFrom, type Formation } from './formation';
import { GeomTable } from './geomtable';
import { reversals, type PathGeom, type Pose, type Reversals } from './path';
import { distanceAt, distanceInto, ease, effective, motion, profileOf, type At, type Profile, type Timing } from './position';

export type Mode = 'rail' | 'tram' | 'metro' | 'bus' | 'boat' | 'funicular' | 'cablecar';

export type Vehicle = {
  id: string;
  lon: number;
  lat: number;
  bearing: number;
  mode: Mode;
  /** The one colour of the vehicle at every level of detail (see `vehicleColor`); shared, never changed. */
  rgb: Rgb;
  line: string;
  alpha: number;
  category: string;
  dims: Dims;
  geom: PathGeom;
  /** Distance along `geom` of the vehicle's midpoint, clamped so no car overshoots its leg (or, when the leg is
   *  shorter than the train, the whole path). */
  drawDist: number;
  legLo: number;
  legHi: number;
};

export type Status = 'live' | 'timetable' | 'reconnecting';

/** The state word shown in the status line. `ready` is false until the first /api/status response has settled. */
export function statusWord(status: Status, ready: boolean): string {
  if (status === 'reconnecting') return 'Reconnecting…';
  if (status === 'live') return 'Delays live';
  return ready ? 'Timetable only' : 'Checking feeds…';
}

/** Age of the last server contact: "just now" under 3 s, then seconds, then whole minutes. */
export function ageText(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 3) return 'just now';
  if (s < 60) return `${s} s ago`;
  return `${Math.floor(s / 60)} min ago`;
}

export type Transport = {
  fetchTrips(box: Box, zoom: number, signal?: AbortSignal): Promise<TripsResponse>;
  openStream(box: Box, zoom: number, handlers: StreamHandlers): () => void;
};

/** Svelte's store contract, so live.ts does not depend on Svelte. */
export type Readable<T> = { subscribe(run: (value: T) => void): () => void };

class Store<T> implements Readable<T> {
  private subs = new Set<(v: T) => void>();
  constructor(private value: T) {}
  get(): T {
    return this.value;
  }
  set(v: T): void {
    if (v === this.value) return;
    this.value = v;
    for (const fn of [...this.subs]) fn(v);
  }
  subscribe(run: (value: T) => void): () => void {
    this.subs.add(run);
    run(this.value);
    return () => this.subs.delete(run);
  }
}

const DEBOUNCE_MS = 300;
/** How much wider than the view the asked box is, on each side, as a fraction of the view. */
const ASK_PAD = 0.15;
/** The server answers (trips and stream) for the asked box grown by this much on each side: `Pad` in listTrips and
 *  `streamPad` in internal/api. Together a pan of 41 % of the view needs no request. */
const SERVER_PAD = 0.2;
const REFETCH_MS = 5 * 60_000;
const FRAME_GAP_MS = 30_000;
/** Back from being away (see `catchUp`): a trips response younger than this is not asked for again. */
const FRESH_MS = 30_000;
/** ... and a request started less than this ago is the one that return already made. */
const JOIN_MS = 2_000;
const SILENCE_MS = 60_000;
const FADE_MS = 2_000;
const BLEND_MS = 4_000; // new delays move the dot to its new position over this long
const MIN_PATH_M = 1; // a shorter path draws no vehicle
const INLINE_ONLY = new GeomTable(undefined);
const POSE: Pose = { lon: 0, lat: 0, bearing: 0 };
const FETCH_TIMEOUT_MS = 15_000;
const RETRY_MS = [2_000, 5_000, 15_000, 30_000]; // then 30 s again

/** Level-of-detail band: below 9, 9 up to 11, 11 and above. */
const band = (zoom: number) => (zoom < 9 ? 0 : zoom < 11 ? 1 : 2);

type Tracked = {
  t0: number;
  sched: Timing[];
  /** The movement drawn: the timetable with delays applied, made drivable (see `motion`). */
  run: Timing[];
  profile: Profile;
  end: number; // effective last arrival, seconds after t0
  length: number; // train length, metres
  /** Where the path reverses: its folds that have a stop within 30 m, each with that stop. */
  rev: Reversals;
  /** Per cusp, whether the leg has switched there (see placeOnPath); a re-added trip starts afresh. */
  latch: Uint8Array;
  vehicle: Vehicle;
  /** Rendering only: metres still to be removed from the position after a timing change. */
  blend?: { offset: number; startMs: number };
};

export class Live {
  readonly status: Readable<Status>;
  readonly feeds: Readable<FeedStatus[]>;

  private statusStore = new Store<Status>('timetable');
  private feedsStore = new Store<FeedStatus[]>([]);
  private trips = new Map<string, Tracked>();
  private offsetMs = 0;
  private pinned: string | null = null;
  /** The geometries of the last trips response: the next one takes over those whose path it still has. */
  private table: GeomTable | undefined;
  private formationOf: (id: string) => Formation | undefined = () => undefined;
  private lastContact: number;
  private lastFrame: number | null = null;

  private pending: { box: Box; zoom: number } | null = null;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private fetched: { padded: Box; zoom: number } | null = null;
  private view: { box: Box; zoom: number } | null = null;
  private closeStream: (() => void) | undefined;
  private firstOpen = true;
  private inflight: AbortController | null = null;
  private askedAt = 0; // when the request in flight started (client clock, ms)
  private fetchedAt: number | null = null; // when the last trips response came
  private streamOpen = false; // the current stream is connected
  private queued = false; // a refetch was requested while one was in flight
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;
  private streamGen = 0; // identifies the current stream, so a replaced one cannot re-arm a reopen
  private streamDead = false; // the browser gave up on the current stream
  private reopenTimer: ReturnType<typeof setTimeout> | undefined;
  private reopenFailures = 0;
  private destroyed = false;
  private timers: ReturnType<typeof setInterval>[] = [];

  constructor(
    private transport: Transport,
    private clock: () => number,
  ) {
    this.status = this.statusStore;
    this.feeds = this.feedsStore;
    this.lastContact = clock();
    this.timers.push(setInterval(() => this.updateStatus(this.clock()), 1000));
    this.timers.push(setInterval(() => this.reload(false), REFETCH_MS));
  }

  /** Records the view; after 300 ms of quiet it refetches if the view needs it. The first view is applied at once:
   *  nothing is on the map yet, so there is nothing to wait for. */
  setView(box: Box, zoom: number): void {
    if (this.destroyed) return;
    this.pending = { box, zoom };
    clearTimeout(this.debounce);
    if (this.view === null) this.applyView();
    else this.debounce = setTimeout(() => this.applyView(), DEBOUNCE_MS);
  }

  /** Call on visibilitychange to visible and on "online". */
  wake(): void {
    if (this.destroyed) return;
    if (this.streamDead) this.reopenStream();
    this.catchUp();
  }

  /**
   * The page is back from being away (hidden, offline, or drawing no frames): what happened meanwhile may have been
   * missed, so the trips are asked for again, replacing a request that may have hung. Not when nothing can have been
   * missed: the last response is recent and the stream, which carries every change since, is connected (a stream
   * that broke unnoticed refetches when it reopens). The visibility change and the first frame after it both come
   * here; the second finds the request of the first and leaves it.
   */
  private catchUp(): void {
    const now = this.clock();
    if (this.inflight && now - this.askedAt < JOIN_MS) return;
    if (this.streamOpen && this.fetchedAt !== null && now - this.fetchedAt < FRESH_MS) return;
    this.reload(true);
  }

  /** Time (client clock, ms) of the last server contact: any stream event or trips response. */
  lastContactAt(): number {
    return this.lastContact;
  }

  /** The pinned trip survives `replaceTrips` when the server's list no longer has it. */
  pin(id: string | null): void {
    this.pinned = id;
  }

  /** Adds a trip that is not in the view (e.g. one opened from a link). */
  addPinned(dto: TripDTO): void {
    this.addTrip(dto);
  }

  /** Where real train formations come from: a trip with one is drawn with its real car count and length. */
  useFormations(get: (id: string) => Formation | undefined): void {
    this.formationOf = get;
  }

  /** Re-reads the formation of a trip already drawn (its answer arrived or changed). Once per answer, not per frame. */
  refreshDims(id: string): void {
    const t = this.trips.get(id);
    if (!t) return;
    t.vehicle.dims = this.dimsOf(id, t.vehicle.mode, t.vehicle.category);
    t.length = trainLength(t.vehicle.dims);
  }

  private dimsOf(id: string, mode: Mode, category: string): Dims {
    const base = dimsFor(mode, category);
    const f = this.formationOf(id);
    return f ? dimsFrom(f, base) : base;
  }

  has(id: string): boolean {
    return this.trips.has(id);
  }

  /** The vehicles of the last `vehicles()` frame, without advancing it: the same reused array, read only. */
  lastVehicles(): readonly Vehicle[] {
    return this.out;
  }

  /** Server time in ms for a client time. */
  serverNowMs(nowMs: number): number {
    return nowMs + this.offsetMs;
  }

  /** Feeds the status line, e.g. from /api/status. */
  setFeeds(feeds: FeedStatus[] | null): void {
    this.feedsStore.set(feeds ?? []);
    this.updateStatus(this.clock());
  }

  destroy(): void {
    this.destroyed = true;
    clearTimeout(this.debounce);
    clearTimeout(this.retryTimer);
    clearTimeout(this.reopenTimer);
    this.timers.forEach(clearInterval);
    this.inflight?.abort();
    this.inflight = null;
    this.closeStream?.();
    this.closeStream = undefined;
  }

  /**
   * Positions for this frame. Allocation-free: the returned array and the Vehicle objects in it are reused and
   * rewritten by the next call, so a caller that keeps the list across frames must copy it.
   */
  vehicles(nowMs: number): Vehicle[] {
    if (this.lastFrame !== null && nowMs - this.lastFrame > FRAME_GAP_MS) this.catchUp();
    this.lastFrame = nowMs;

    const silence = nowMs - this.lastContact;
    this.frameAlpha = silence <= SILENCE_MS ? 1 : Math.max(0, 1 - (silence - SILENCE_MS) / FADE_MS);
    this.frameSec = (nowMs + this.offsetMs) / 1000;
    this.frameMs = nowMs;
    this.out.length = 0;
    this.trips.forEach(this.place);
    return this.out;
  }

  private out: Vehicle[] = [];
  private frameAlpha = 1;
  private frameSec = 0;
  private frameMs = 0;
  private at: At = { dist: 0, ok: false };

  /** One trip of the frame `vehicles` is building (a bound method, so the Map walk allocates nothing). */
  private place = (t: Tracked, id: string): void => {
    const at = this.frameSec - t.t0;
    if (at > t.end) {
      this.trips.delete(id);
      return;
    }
    const d = distanceInto(t.run, at, t.profile.accel, this.at);
    if (!d.ok) return;
    const v = t.vehicle;
    const dist = blended(t, d.dist, this.frameMs);
    placeOnPath(dist, at, t.rev, t.run, v.geom.length, t.length, v, t.latch, t.blend !== undefined);
    v.geom.poseAt(v.drawDist, POSE);
    v.lon = POSE.lon;
    v.lat = POSE.lat;
    v.bearing = POSE.bearing;
    v.alpha = this.frameAlpha;
    this.out.push(v);
  };

  private applyView(): void {
    if (this.destroyed) return;
    const next = this.pending;
    this.pending = null;
    if (!next) return;
    this.view = next;
    const f = this.fetched;
    if (f && band(f.zoom) === band(next.zoom) && inside(next.box, f.padded)) return;
    this.firstOpen = true;
    this.startStream(next.box, next.zoom);
    this.load(true);
  }

  /** Replaces the stream. A new stream starts alive with no reopen pending. */
  private startStream(box: Box, zoom: number): void {
    this.closeStream?.();
    clearTimeout(this.reopenTimer);
    this.reopenTimer = undefined;
    this.streamDead = false;
    this.streamOpen = false;
    this.closeStream = this.transport.openStream(asked(box), zoom, this.handlers(++this.streamGen));
  }

  /** Reopens a closed stream for the current view; its `open` event then refetches the trips. */
  private reopenStream(): void {
    if (this.destroyed || !this.view) return;
    this.firstOpen = false;
    this.startStream(this.view.box, this.view.zoom);
  }

  private onStreamError(closed: boolean): void {
    this.streamOpen = false;
    if (!closed || this.destroyed || this.reopenTimer !== undefined) return;
    this.streamDead = true;
    const wait = RETRY_MS[Math.min(this.reopenFailures++, RETRY_MS.length - 1)];
    this.reopenTimer = setTimeout(() => {
      this.reopenTimer = undefined;
      this.reopenStream();
    }, wait);
  }

  /** Refetches for the current view; with abort, a request in flight is replaced. */
  private reload(abort: boolean): void {
    if (this.view) this.load(abort);
  }

  private load(abort: boolean): void {
    const view = this.view;
    if (!view || this.destroyed) return;
    if (this.inflight) {
      if (!abort) {
        this.queued = true; // runs once the request in flight is done
        return;
      }
      this.inflight.abort();
    }
    this.queued = false;
    clearTimeout(this.retryTimer);
    const ctl = new AbortController();
    this.inflight = ctl;
    this.askedAt = this.clock();
    const box = asked(view.box);
    const timeout = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
    let ok = false;
    this.transport
      .fetchTrips(box, view.zoom, ctl.signal)
      .then((res) => {
        if (this.inflight !== ctl) return; // superseded
        ok = true;
        this.fetched = { padded: grow(box, SERVER_PAD), zoom: view.zoom };
        this.fetchedAt = this.clock();
        this.touch(res.now);
        this.replaceTrips(res.trips, res.paths);
      })
      .catch(() => {
        // network trouble or timeout: handled below
      })
      .finally(() => {
        clearTimeout(timeout);
        if (this.inflight !== ctl) return;
        this.inflight = null;
        if (ok) this.failures = 0;
        if (this.queued) this.load(false);
        else if (!ok) {
          const wait = RETRY_MS[Math.min(this.failures++, RETRY_MS.length - 1)];
          this.retryTimer = setTimeout(() => this.load(false), wait);
        }
      });
  }

  private handlers(gen: number): StreamHandlers {
    return {
      error: (closed) => {
        if (gen === this.streamGen) this.onStreamError(closed);
      },
      open: () => {
        if (gen === this.streamGen) {
          this.reopenFailures = 0;
          this.streamOpen = true;
        }
        if (this.firstOpen) this.firstOpen = false;
        else this.reload(false); // the stream carries only changes
      },
      trip: (e) => {
        this.touch();
        this.addTrip(e.trip);
      },
      delay: (e) => {
        this.touch();
        const t = this.trips.get(e.id);
        if (t) {
          const nowMs = this.clock();
          const at = (nowMs + this.offsetMs) / 1000 - t.t0;
          const shown = distanceAt(t.run, at, t.profile.accel);
          t.run = motion(effective(t.sched, e.delays), t.profile);
          t.end = lastArrival(t.run);
          // Keep the dot where it is drawn and let it slide to the new timing.
          const next = distanceAt(t.run, at, t.profile.accel);
          const from = shown.ok && next.ok ? blended(t, shown.dist, nowMs) : 0;
          t.blend = shown.ok && next.ok ? { offset: from - next.dist, startMs: nowMs } : undefined;
        }
      },
      cancel: (e) => {
        this.touch();
        this.trips.delete(e.id);
      },
      status: (e) => {
        this.touch();
        this.setFeeds(e.feeds);
      },
      clock: (e) => this.touch(e.now),
    };
  }

  /** Marks server contact; a server time (unix seconds) also updates the clock offset. */
  private touch(serverNow?: number): void {
    const now = this.clock();
    this.lastContact = now;
    if (serverNow !== undefined) this.offsetMs = serverNow * 1000 - now;
    this.updateStatus(now);
  }

  private replaceTrips(list: TripDTO[], paths?: string[]): void {
    const keep = this.pinned === null ? undefined : this.trips.get(this.pinned);
    this.trips.clear();
    const table = (this.table = new GeomTable(paths, undefined, this.table));
    for (const dto of list) this.addTrip(dto, table);
    if (keep && this.pinned !== null && !this.trips.has(this.pinned)) this.trips.set(this.pinned, keep);
  }

  /** `table` resolves `pathRef` of a list response; a trip with an inline path (stream, detail) needs none. */
  private addTrip(dto: TripDTO, table: GeomTable = INLINE_ONLY): void {
    if (dto.cancelled) {
      this.trips.delete(dto.id);
      return;
    }
    const geom = table.geomFor(dto);
    if (!(geom.length >= MIN_PATH_M)) {
      // nowhere to draw it (one point, or none): no vehicle; the panel's detail is fetched on its own
      this.trips.delete(dto.id);
      return;
    }
    const sched: Timing[] = dto.stops.map(([arr, dep, dist]) => ({ arr, dep, dist }));
    const rev = reversals(geom.folds, sched.map((s) => s.dist));
    const mode = dto.mode as Mode;
    const profile = profileOf(mode);
    const run = motion(effective(sched, dto.delays), profile);
    const dims = this.dimsOf(dto.id, mode, dto.category);
    this.trips.set(dto.id, {
      t0: dto.t0,
      sched,
      run,
      profile,
      end: lastArrival(run),
      length: trainLength(dims),
      rev,
      latch: new Uint8Array(rev.at.length),
      vehicle: {
        id: dto.id,
        lon: 0,
        lat: 0,
        bearing: 0,
        mode,
        rgb: vehicleColor(dto),
        line: dto.line,
        alpha: 1,
        category: dto.category,
        dims,
        geom,
        drawDist: 0,
        legLo: 0,
        legHi: 0,
      },
    });
  }

  private updateStatus(nowMs: number): void {
    if (nowMs - this.lastContact > SILENCE_MS) this.statusStore.set('reconnecting');
    else this.statusStore.set(this.feedsStore.get().some((f) => f.realtime === 'live') ? 'live' : 'timetable');
  }
}

/** The distance to draw: the model's distance plus what is left of a timing-change blend. Clears a finished blend. */
function blended(t: Tracked, dist: number, nowMs: number): number {
  const b = t.blend;
  if (!b) return dist;
  const k = (nowMs - b.startMs) / BLEND_MS;
  if (k >= 1) {
    t.blend = undefined;
    return dist;
  }
  const d = dist + b.offset * (1 - ease(Math.max(k, 0)));
  return Math.min(Math.max(d, t.run[0].dist), t.run[t.run.length - 1].dist);
}

const lastArrival = (run: Timing[]) => (run.length ? run[run.length - 1].arr : -Infinity);

function grow(b: Box, pad: number): Box {
  const w = (b.maxLon - b.minLon) * pad;
  const h = (b.maxLat - b.minLat) * pad;
  return { minLon: b.minLon - w, minLat: b.minLat - h, maxLon: b.maxLon + w, maxLat: b.maxLat + h };
}

/** The box asked of the server for a view: wider, and within the longitudes and latitudes the server accepts. */
function asked(view: Box): Box {
  const b = grow(view, ASK_PAD);
  return { minLon: Math.max(-180, b.minLon), minLat: Math.max(-90, b.minLat), maxLon: Math.min(180, b.maxLon), maxLat: Math.min(90, b.maxLat) };
}

function inside(b: Box, outer: Box): boolean {
  return b.minLon >= outer.minLon && b.maxLon <= outer.maxLon && b.minLat >= outer.minLat && b.maxLat <= outer.maxLat;
}
