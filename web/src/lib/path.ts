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
export function makePath(points: [number, number][]): PathGeom {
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

/**
 * Vertices where the chord heading over the 20 m before (less where the path starts sooner) and the 20 m after turns
 * by more than 150°. Neighbouring vertices of one fold all pass that test; the one with the sharpest turn between its
 * own two segments stands for them.
 */
function findFolds(points: [number, number][], cum: Float64Array, bearings: Float64Array): Float64Array {
  const n = points.length;
  const out: number[] = [];
  const back: [number, number] = [0, 0];
  const ahead: [number, number] = [0, 0];
  let best = -1; // vertex standing for the fold being collected
  let bestTurn = -1;
  let lastHit = -Infinity; // distance of the last vertex that passed
  const flush = () => {
    if (best >= 0) out.push(cum[best]);
    best = -1;
    bestTurn = -1;
  };
  for (let i = 1; i < n - 1; i++) {
    const d = cum[i];
    if (d <= 0 || d >= cum[n - 1] || cum[i + 1] === d) continue; // of repeated vertices, the last one
    pointAt(points, cum, d - FOLD_WINDOW_M, back);
    pointAt(points, cum, d + FOLD_WINDOW_M, ahead);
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
  return Float64Array.from(out);
}

/** The folds that are reversals: those with a stop within 30 m along the path. `stops` are the stops' distances. */
export function reversals(folds: Float64Array, stops: ArrayLike<number>): Float64Array {
  const keep: number[] = [];
  for (let i = 0; i < folds.length; i++) {
    for (let j = 0; j < stops.length; j++) {
      if (Math.abs(stops[j] - folds[i]) <= REVERSAL_STOP_M) {
        keep.push(folds[i]);
        break;
      }
    }
  }
  return Float64Array.from(keep);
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
