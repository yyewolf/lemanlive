const EARTH_RADIUS = 6371008.8; // metres, same as the Go server
const RAD = Math.PI / 180;
const CUSP_DEG = 150;
/** Path length (metres) over which the direction before and after a vertex is measured for a reversal. */
export const FOLD_WINDOW_M = 20;
/** A fold is a reversal only with a stop this close (metres along the path). */
export const REVERSAL_STOP_M = 30;

export type Pose = { lon: number; lat: number; bearing: number }; // bearing deg clockwise from north, 0..360

export interface PathGeom {
  readonly length: number; // metres
  /** Distances of folds: vertices where the direction over 20 m before and 20 m after turns by more than 150°.
   *  Only a fold near a stop is a reversal (see `reversals`). */
  readonly folds: Float64Array;
  poseAt(dist: number, out: Pose): Pose; // clamps dist to [0, length]; writes into out
}

function haversine(a: [number, number], b: [number, number]): number {
  const dLat = (b[1] - a[1]) * RAD;
  const dLon = (b[0] - a[0]) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS * Math.asin(Math.sqrt(h));
}

/** Initial bearing from a to b in degrees clockwise from north, 0..360. */
function bearingOf(a: [number, number], b: [number, number]): number {
  const dLon = (b[0] - a[0]) * RAD;
  const y = Math.sin(dLon) * Math.cos(b[1] * RAD);
  const x = Math.cos(a[1] * RAD) * Math.sin(b[1] * RAD) - Math.sin(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.cos(dLon);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}

/**
 * Builds a path over cumulative haversine metres. Zero-length segments keep the
 * heading of the last real segment (the first real one when leading), so a
 * vehicle never turns north while dwelling. Only a path with no real segment
 * has bearing 0.
 */
/** Cumulative metres per vertex, and per segment the heading (a zero-length segment keeps the last real one). */
function measure(points: [number, number][]): { cum: Float64Array; bearings: Float64Array } {
  const n = points.length;
  const cum = new Float64Array(n);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + haversine(points[i - 1], points[i]);
  const segs = Math.max(n - 1, 0);
  const real = (i: number) => cum[i + 1] > cum[i];
  const bearings = new Float64Array(segs);
  let first = -1;
  for (let i = 0; i < segs; i++) {
    if (real(i)) {
      first = i;
      break;
    }
  }
  let heading = first >= 0 ? bearingOf(points[first], points[first + 1]) : 0;
  for (let i = 0; i < segs; i++) {
    if (real(i)) heading = bearingOf(points[i], points[i + 1]);
    bearings[i] = heading;
  }
  return { cum, bearings };
}

export function makePath(points: [number, number][]): PathGeom {
  const n = points.length;
  const segs = Math.max(n - 1, 0);
  const { cum, bearings } = measure(points);
  const folds = findFolds(points, cum, bearings);
  const length = n > 0 ? cum[n - 1] : 0;
  return {
    length,
    folds,
    poseAt(dist, out) {
      if (n === 0) {
        out.lon = 0;
        out.lat = 0;
        out.bearing = 0;
        return out;
      }
      if (n === 1) {
        out.lon = points[0][0];
        out.lat = points[0][1];
        out.bearing = 0;
        return out;
      }
      const d = Math.min(Math.max(dist, 0), length);
      // last segment i with cum[i] <= d, so a vertex belongs to the outgoing segment
      let lo = 0;
      let hi = segs - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (cum[mid] <= d) lo = mid;
        else hi = mid - 1;
      }
      const a = points[lo];
      const b = points[lo + 1];
      const seg = cum[lo + 1] - cum[lo];
      const f = seg > 0 ? (d - cum[lo]) / seg : 0;
      out.lon = a[0] + f * (b[0] - a[0]);
      out.lat = a[1] + f * (b[1] - a[1]);
      out.bearing = bearings[lo];
      return out;
    },
  };
}

/** The point `d` metres along the polyline (clamped), written into `out` as [lon, lat]. */
function pointAt(points: [number, number][], cum: Float64Array, d: number, out: [number, number]): [number, number] {
  const n = points.length;
  const x = Math.min(Math.max(d, 0), cum[n - 1]);
  let lo = 0;
  let hi = n - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cum[mid] <= x) lo = mid;
    else hi = mid - 1;
  }
  const seg = cum[lo + 1] - cum[lo];
  const f = seg > 0 ? (x - cum[lo]) / seg : 0;
  out[0] = points[lo][0] + f * (points[lo + 1][0] - points[lo][0]);
  out[1] = points[lo][1] + f * (points[lo + 1][1] - points[lo][1]);
  return out;
}

const turnOf = (a: number, b: number) => Math.abs(((b - a + 540) % 360) - 180);

/** Where a cursor stands: the last segment start `lo` with cum[lo] <= x, for x that only grows (no search). */
type Cursor = { lo: number };

/** `pointAt` for a non-decreasing sequence of `d`: the cursor only moves forward, so a whole scan is linear. */
function pointFrom(points: [number, number][], cum: Float64Array, d: number, c: Cursor, out: [number, number]): [number, number] {
  const n = points.length;
  const x = Math.min(Math.max(d, 0), cum[n - 1]);
  while (c.lo < n - 2 && cum[c.lo + 1] <= x) c.lo++;
  const lo = c.lo;
  const seg = cum[lo + 1] - cum[lo];
  const f = seg > 0 ? (x - cum[lo]) / seg : 0;
  out[0] = points[lo][0] + f * (points[lo + 1][0] - points[lo][0]);
  out[1] = points[lo][1] + f * (points[lo + 1][1] - points[lo][1]);
  return out;
}

/**
 * Candidate folds: vertices where the chord heading over the 20 m before (less where the path starts sooner) and the
 * 20 m after turns by more than 150°. Neighbouring vertices of one fold all pass that test; the one with the sharpest
 * turn between its own two segments stands for them. Linear: the two window ends are advancing cursors.
 */
function scanFolds(points: [number, number][], cum: Float64Array, bearings: Float64Array): number[] {
  const n = points.length;
  const out: number[] = [];
  const back: [number, number] = [0, 0];
  const ahead: [number, number] = [0, 0];
  const behind: Cursor = { lo: 0 };
  const front: Cursor = { lo: 0 };
  let best = -1; // vertex standing for the fold being collected
  let bestTurn = -1;
  let lastHit = -Infinity; // distance of the last vertex that passed
  const flush = () => {
    if (best >= 0) out.push(best);
    best = -1;
    bestTurn = -1;
  };
  for (let i = 1; i < n - 1; i++) {
    const d = cum[i];
    if (d <= 0 || d >= cum[n - 1] || cum[i + 1] === d) continue; // of repeated vertices, the last one
    pointFrom(points, cum, d - FOLD_WINDOW_M, behind, back);
    pointFrom(points, cum, d + FOLD_WINDOW_M, front, ahead);
    const v = points[i];
    if ((back[0] === v[0] && back[1] === v[1]) || (ahead[0] === v[0] && ahead[1] === v[1])) continue;
    const turn = turnOf(bearingOf(back, v), bearingOf(v, ahead));
    if (turn <= CUSP_DEG) continue;
    if (d - lastHit > FOLD_WINDOW_M) flush();
    lastHit = d;
    const local = turnOf(bearings[i - 1], bearings[i]);
    if (local > bestTurn) {
      best = i;
      bestTurn = local;
    }
  }
  flush();
  return out;
}

/** The long window that confirms a fold: 50 m each side, or what exists down to 30 m. */
export const LONG_WINDOW_M = 50;
const LONG_MIN_M = 30;
/** Near a path end: the way out must stay this close to the way in, over at least FALLBACK_MIN_M. */
const FALLBACK_NEAR_M = 5;
const FALLBACK_MIN_M = 10;

/**
 * Whether a candidate at vertex i is a real fold: the turn over the long window (50 m, or what exists if at least 30 m
 * on each side) also exceeds 150°, so a sideways spur shallower than about 39.5 m is not one. Closer to a path end,
 * the outgoing stretch must stay within 5 m of the incoming one for as long as both exist (at least 10 m).
 */
function confirmFold(points: [number, number][], cum: Float64Array, i: number): boolean {
  const d = cum[i];
  const length = cum[points.length - 1];
  const before = Math.min(LONG_WINDOW_M, d);
  const after = Math.min(LONG_WINDOW_M, length - d);
  const a: [number, number] = [0, 0];
  const b: [number, number] = [0, 0];
  const v = points[i];
  if (before >= LONG_MIN_M && after >= LONG_MIN_M) {
    pointAt(points, cum, d - before, a);
    pointAt(points, cum, d + after, b);
    return turnOf(bearingOf(a, v), bearingOf(v, b)) > CUSP_DEG;
  }
  const span = Math.min(d, length - d);
  if (span < FALLBACK_MIN_M) return false;
  for (let s = 1; ; s = Math.min(s + 1, span)) {
    if (haversine(pointAt(points, cum, d - s, a), pointAt(points, cum, d + s, b)) > FALLBACK_NEAR_M) return false;
    if (s >= span) return true;
  }
}

/** Candidate folds (20 m test only) of a polyline, as distances. Exposed for tests. */
export function foldCandidates(points: [number, number][]): Float64Array {
  const { cum, bearings } = measure(points);
  return Float64Array.from(scanFolds(points, cum, bearings), (i) => cum[i]);
}

function findFolds(points: [number, number][], cum: Float64Array, bearings: Float64Array): Float64Array {
  const keep: number[] = [];
  for (const i of scanFolds(points, cum, bearings)) if (confirmFold(points, cum, i)) keep.push(cum[i]);
  return Float64Array.from(keep);
}

/** Reversal cusps with, for each, the index of the stop that makes it one. */
export type Reversals = { at: Float64Array; stop: Int32Array };

/** The folds that are reversals: those with a stop within 30 m along the path (the nearest such stop is kept with
 *  the cusp: the train turns at that stop's departure). `stops` are the stops' distances. */
export function reversals(folds: Float64Array, stops: ArrayLike<number>): Reversals {
  const at: number[] = [];
  const stop: number[] = [];
  for (let i = 0; i < folds.length; i++) {
    let near = -1;
    for (let j = 0; j < stops.length; j++) {
      const gap = Math.abs(stops[j] - folds[i]);
      if (gap <= REVERSAL_STOP_M && (near < 0 || gap < Math.abs(stops[near] - folds[i]))) near = j;
    }
    if (near >= 0) {
      at.push(folds[i]);
      stop.push(near);
    }
  }
  return { at: Float64Array.from(at), stop: Int32Array.from(stop) };
}

const chordA: Pose = { lon: 0, lat: 0, bearing: 0 };
const chordB: Pose = { lon: 0, lat: 0, bearing: 0 };

/** Heading (degrees clockwise from north) of the chord from `dist - half` to `dist + half` along the path; the path's
 *  own heading at `dist` when the chord is too short to have one. */
export function chordBearing(geom: PathGeom, dist: number, half: number): number {
  geom.poseAt(dist + half, chordA);
  geom.poseAt(dist - half, chordB);
  const my = (chordA.lat + chordB.lat) / 2;
  const dx = (chordA.lon - chordB.lon) * Math.cos(my * RAD);
  const dy = chordA.lat - chordB.lat;
  if (Math.hypot(dx, dy) > 1e-12) return (Math.atan2(dx, dy) / RAD + 360) % 360;
  return geom.poseAt(dist, chordA).bearing;
}
