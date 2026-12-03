import type { Box, Stop, StopBoard, StopsResponse } from './api';
import { hhmm, KIND, tripTitle } from './detail';
import type { Mode } from './live';
import { vehicleColor } from './palette';

/**
 * How big a stop is, by the biggest mode that calls there: 0 a rail station, 1 a tram, metro, boat, funicular or cable car
 * stop, 2 a bus stop. Bigger ones appear earlier as the map zooms in, and win the room for their names.
 */
export type StopTier = 0 | 1 | 2;

export function stopTier(modes: readonly string[] | null | undefined): StopTier {
  if (!modes || modes.length === 0) return 2;
  if (modes.includes('rail')) return 0;
  return modes.some((m) => m !== 'bus') ? 1 : 2;
}

/** The zoom from which a tier's markers are drawn. The server lists stops by the same rule (StopModesForZoom in
 *  internal/index/stops.go): change both together. Below the first nothing is asked for at all. */
export const STOP_ZOOM: readonly [number, number, number] = [8, 11, 13];
/** The zoom from which a tier's names are drawn (where they find room, see the layer): always later than its markers. */
export const STOP_NAME_ZOOM: readonly [number, number, number] = [10, 13.5, 15.5];

export const stopShown = (tier: StopTier, zoom: number): boolean => zoom >= STOP_ZOOM[tier];
export const nameShown = (tier: StopTier, zoom: number): boolean => zoom >= STOP_NAME_ZOOM[tier];

/** Which set of stops the server sends at a zoom: 0 none, then one more tier at each threshold. */
const band = (zoom: number): number => STOP_ZOOM.filter((z) => zoom >= z).length;

/** The id of the stop nearest to (x, y) among the first `n` screen points, when it is within `radius` px; else null. */
export function pickStop(points: readonly { id: string; x: number; y: number }[], n: number, x: number, y: number, radius: number): string | null {
  let best: string | null = null;
  let bestD = radius;
  for (let i = 0; i < n; i++) {
    const d = Math.hypot(points[i].x - x, points[i].y - y);
    if (d <= bestD) {
      bestD = d;
      best = points[i].id;
    }
  }
  return best;
}

/** How much wider than the view the asked box is, on each side, as a fraction of the view: small pans then need no request. */
const PAD = 0.3;

const covers = (outer: Box, inner: Box) =>
  outer.minLon <= inner.minLon && outer.minLat <= inner.minLat && outer.maxLon >= inner.maxLon && outer.maxLat >= inner.maxLat;

/** A view is asked for once the map has been still this long (the first one at once), as for the trips. */
const DEBOUNCE_MS = 300;

/**
 * The stops around the view. Stops do not move, so they are asked for only when the view leaves the box last answered
 * or the zoom crosses to another set of them, never on a timer. `onchange` runs when `stops` is replaced.
 */
export class StopsView {
  stops: Stop[] = [];
  private have: { box: Box; band: number; truncated: boolean } | null = null;
  private ctl: AbortController | undefined;
  private pending: { view: Box; zoom: number } | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private started = false;

  constructor(
    private deps: { fetchStops: (box: Box, zoom: number, signal?: AbortSignal) => Promise<StopsResponse> },
    private onchange: () => void,
  ) {}

  /** Records the view; after 300 ms without another it is asked for if what is held does not cover it. The first
   *  view is taken at once: nothing is drawn yet. */
  setView(view: Box, zoom: number): void {
    this.pending = { view, zoom };
    clearTimeout(this.timer);
    if (!this.started) {
      this.started = true;
      this.apply();
    } else this.timer = setTimeout(() => this.apply(), DEBOUNCE_MS);
  }

  private apply(): void {
    const next = this.pending;
    this.pending = null;
    if (!next) return;
    const { view, zoom } = next;
    const b = band(zoom);
    if (b === 0) {
      this.ctl?.abort();
      this.ctl = undefined;
      this.have = null;
      if (this.stops.length) {
        this.stops = [];
        this.onchange();
      }
      return;
    }
    const h = this.have;
    if (h && h.band === b && !h.truncated && covers(h.box, view)) return;
    const dx = (view.maxLon - view.minLon) * PAD;
    const dy = (view.maxLat - view.minLat) * PAD;
    const box: Box = {
      minLon: Math.max(-180, view.minLon - dx),
      minLat: Math.max(-90, view.minLat - dy),
      maxLon: Math.min(180, view.maxLon + dx),
      maxLat: Math.min(90, view.maxLat + dy),
    };
    this.ctl?.abort();
    const ctl = (this.ctl = new AbortController());
    this.deps.fetchStops(box, zoom, ctl.signal).then(
      (r) => {
        if (this.ctl !== ctl) return; // superseded
        this.have = { box, band: b, truncated: r.truncated };
        this.stops = r.stops;
        this.onchange();
      },
      () => {
        // offline or aborted: what is drawn stays, and the next move asks again
        if (this.ctl === ctl) this.have = null;
      },
    );
  }

  destroy(): void {
    clearTimeout(this.timer);
    this.pending = null;
    this.ctl?.abort();
    this.ctl = undefined;
  }
}

export type BoardRow = {
  trip: string;
  /** "IC 1", "T 12": as the trip panel titles it */
  title: string;
  destination: string;
  /** "" when the feed names none */
  platform: string;
  scheduled: string; // "HH:MM" Europe/Zurich
  expected: string | null; // null when equal, or without real-time data
  cancelled: boolean;
  /** the line's colour as the map draws it, for CSS */
  color: string;
};
export type BoardModel = { title: string; kinds: string; rows: BoardRow[] };

/** What the stop panel shows. `live` is whether real-time data is arriving at all; without it only the timetable counts. */
export function boardModel(b: StopBoard, nowSec: number, live: boolean): BoardModel {
  const kinds = b.modes.map((m) => KIND[m as Mode] ?? '').filter(Boolean);
  const rows: BoardRow[] = [];
  for (const d of b.departures) {
    const delay = live && d.realtime ? d.delay : 0;
    if (d.time + delay < nowSec) continue; // left since the board was fetched
    const scheduled = hhmm(d.time);
    const shown = hhmm(d.time + delay);
    const [r, g, bl] = vehicleColor({ color: d.color, mode: d.mode, line: d.line, category: d.category, operator: d.operator });
    rows.push({
      trip: d.trip,
      title: tripTitle(d.category, d.line),
      destination: d.headsign,
      platform: d.platform ?? '',
      scheduled,
      expected: shown === scheduled ? null : shown,
      cancelled: d.cancelled === true,
      color: `rgb(${r} ${g} ${bl})`,
    });
  }
  return {
    title: b.name,
    kinds: kinds.map((k, i) => (i === 0 ? k : k.toLowerCase())).join(', '),
    rows,
  };
}
