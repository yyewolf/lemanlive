import type { Mode } from './live';
import type { PathGeom } from './path';
import { GHOST, trackZ, type Structs } from './structures';

// The rail a vehicle runs on, apart from the ground. On relief a train that followed the ground would ride every bump
// of the elevation tiles, tilting up and down; a real line is laid flat, cut into hills and banked over hollows. The
// rail here is the track's height (the ground, or straight through tunnels and over bridges: see trackZ) smoothed
// along the path with a wide filter, so it runs above the ground in places and under it in others, and the cars on it
// barely tilt. Under the ground a car is drawn faint, as in a tunnel.

/** Metres between the samples of a rail's profile. */
export const STEP_M = 20;
/** Samples computed together, lazily, as vehicles reach them. */
const CHUNK = 64;

/**
 * Half-width (metres) of the smoothing filter of a mode's rail: 0 for what has none (a bus is on the road, a boat on the
 * water, a cable car hangs from its rope). A main line is the flattest; a metro climbs, a tram follows its street.
 */
export function smoothingFor(mode: Mode): number {
  switch (mode) {
    case 'rail':
      return 600;
    case 'metro':
      return 250;
    case 'tram':
      return 100;
    case 'funicular':
      return 60;
    default:
      return 0;
  }
}

/** Metres under the ground at which a car begins to fade, and below which it is as faint as deep in a tunnel. */
export const UNDER_FROM_M = 2;
export const UNDER_FULL_M = 10;

/** How opaque a car is drawn whose rail is `depth` metres under the ground (negative: above it). */
export function underOpacity(depth: number): number {
  const k = Math.min(1, Math.max(0, (depth - UNDER_FROM_M) / (UNDER_FULL_M - UNDER_FROM_M)));
  return 1 - (1 - GHOST) * k * k * (3 - 2 * k);
}

type Ground = (lon: number, lat: number) => number;

/** The smoothed height profile of one path, sampled every STEP_M and kept until the ground changes. */
export class Rail {
  /** Samples: 0 at the start, `last` at the end. */
  readonly last: number;
  /** Metres between samples: STEP_M or a little less, so they fall evenly from end to end. */
  readonly step: number;
  private readonly half: number; // filter half-width in samples
  private raw: (Float64Array | undefined)[] = [];
  private smooth: (Float64Array | undefined)[] = [];
  private epoch = NaN;
  private ground: Ground = () => 0;

  constructor(
    readonly geom: PathGeom,
    readonly structs: Structs | undefined,
    smoothing: number,
  ) {
    this.last = Math.max(1, Math.ceil(geom.length / STEP_M));
    this.step = geom.length / this.last;
    this.half = this.step > 0 ? Math.round(smoothing / this.step) : 0;
  }

  /** Before reading heights: the ground they come from, and its epoch (a new epoch drops what was computed). */
  use(ground: Ground, epoch: number): this {
    this.ground = ground;
    if (epoch !== this.epoch) {
      this.epoch = epoch;
      this.raw = [];
      this.smooth = [];
    }
    return this;
  }

  /** Metres along the path of sample `k`. */
  private distOf(k: number): number {
    return k === this.last ? this.geom.length : k * this.step;
  }

  private rawAt(k: number): number {
    const c = (k / CHUNK) | 0;
    let a = this.raw[c];
    if (!a) {
      a = this.raw[c] = new Float64Array(CHUNK);
      for (let i = 0; i < CHUNK; i++) {
        const j = c * CHUNK + i;
        if (j > this.last) break;
        a[i] = trackZ(this.geom, this.structs, this.distOf(j), this.ground);
      }
    }
    return a[k - c * CHUNK];
  }

  /**
   * Sample `k` after the triangle filter. Near the ends the window shrinks to what fits on both sides, so the rail meets
   * the ground at the termini and a steady slope stays exactly that slope (the filter is symmetric).
   */
  private smoothAt(k: number): number {
    const c = (k / CHUNK) | 0;
    let a = this.smooth[c];
    if (!a) {
      a = this.smooth[c] = new Float64Array(CHUNK).fill(NaN);
    }
    const i = k - c * CHUNK;
    let v = a[i];
    if (Number.isNaN(v)) {
      const h = Math.min(this.half, k, this.last - k);
      let sum = this.rawAt(k) * (h + 1);
      let w = h + 1;
      for (let d = 1; d <= h; d++) {
        const wd = h + 1 - d;
        sum += (this.rawAt(k - d) + this.rawAt(k + d)) * wd;
        w += 2 * wd;
      }
      v = a[i] = sum / w;
    }
    return v;
  }

  /** Height (metres above sea level) of the rail `dist` metres along the path, clamped to its ends. */
  z(dist: number): number {
    if (!(this.step > 0)) return this.rawAt(0);
    const d = Math.min(Math.max(dist, 0), this.geom.length);
    const k = Math.min(Math.floor(d / this.step), this.last - 1);
    const d0 = this.distOf(k);
    const d1 = this.distOf(k + 1);
    const t = d1 > d0 ? (d - d0) / (d1 - d0) : 0;
    const z0 = this.smoothAt(k);
    return z0 + (this.smoothAt(k + 1) - z0) * t;
  }
}

const rails = new WeakMap<PathGeom, Map<number, Rail>>();

/** The rail of a path for a mode, or undefined for a mode without one; shared by every vehicle on that path. */
export function railFor(geom: PathGeom, structs: Structs | undefined, mode: Mode): Rail | undefined {
  const s = smoothingFor(mode);
  if (s === 0) return undefined;
  let m = rails.get(geom);
  if (!m) rails.set(geom, (m = new Map()));
  let r = m.get(s);
  // trips on one path each bring their own copy of its structures (one JSON array per trip): compared by content
  if (!r || !sameStructs(r.structs, structs)) m.set(s, (r = new Rail(geom, structs, s)));
  return r;
}

function sameStructs(a: Structs | undefined, b: Structs | undefined): boolean {
  if (a === b) return true;
  const n = a?.length ?? 0;
  if (n !== (b?.length ?? 0)) return false;
  for (let i = 0; i < n; i++) {
    const x = a![i];
    const y = b![i];
    if (x[0] !== y[0] || x[1] !== y[1] || x[2] !== y[2]) return false;
  }
  return true;
}
