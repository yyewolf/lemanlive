import type { Mode } from './live';
import type { Timing } from './position';
import type { Reversals } from './path';

export type Dims = { cars: number; carLength: number; gap: number }; // metres

const LONG_DISTANCE = new Set(['IC', 'IR', 'EC', 'ICE', 'TGV', 'RJX', 'NJ', 'ICN']);

export function dimsFor(mode: Mode, category: string): Dims {
  const d = (cars: number, carLength: number): Dims => ({ cars, carLength, gap: 1 });
  switch (mode) {
    case 'rail':
      if (LONG_DISTANCE.has(category)) return d(8, 26.5);
      return category === 'RE' ? d(6, 25) : d(4, 18.5);
    case 'tram':
      return d(3, 14);
    case 'metro':
      return d(2, 15);
    case 'boat':
      return d(1, 48);
    default:
      return d(1, 12); // bus, funicular, cable car
  }
}

export function trainLength(d: Dims): number {
  return d.cars * d.carLength + (d.cars - 1) * d.gap;
}

/** A train never shrinks below this share of its length; a path shorter than that draws one car. */
export const MIN_CAR_SCALE = 0.5;

/**
 * Midpoint distance of the vehicle: d clamped to [lo + L/2, hi - L/2]. A leg shorter than the train clamps to the
 * whole path [L/2, pathLength - L/2] instead (the cars then run on past the leg's ends); a path shorter than the
 * train puts the midpoint in its middle.
 */
export function drawDistance(d: number, lo: number, hi: number, length: number, pathLength: number): number {
  if (hi - lo >= length) return Math.min(Math.max(d, lo + length / 2), hi - length / 2);
  if (pathLength < length) return pathLength / 2;
  return Math.min(Math.max(d, length / 2), pathLength - length / 2);
}

/** The leg [lo, hi] containing d, written into `out`; at a cusp the incoming leg until `leaving`. */
export function legAt(cusps: Float64Array, length: number, d: number, leaving: boolean, out: { lo: number; hi: number }): { lo: number; hi: number } {
  let lo = 0;
  for (let i = 0; i < cusps.length; i++) {
    const c = cusps[i];
    if (d < c || (d === c && !leaving)) {
      out.lo = lo;
      out.hi = c;
      return out;
    }
    lo = c;
  }
  out.lo = lo;
  out.hi = length;
  return out;
}

/** How much the cars are scaled on a path of this length: 1, or path / train when shorter, never below 0.5;
 *  0 when the path is too short even for that (one car of nominal length is drawn instead). */
export function carScale(pathLength: number, d: Dims): number {
  const full = trainLength(d);
  if (pathLength >= full) return 1;
  const k = pathLength / full;
  return k >= MIN_CAR_SCALE ? k : 0;
}

/** Length of each drawn car on a path of this length (see `carScale`). */
export function carLengthOn(pathLength: number, d: Dims): number {
  const k = carScale(pathLength, d);
  return k === 0 ? d.carLength : d.carLength * k;
}

/** Car centre distances, front first, for a midpoint; returns how many cars are drawn (one when `carScale` is 0). */
export function carDistances(mid: number, pathLength: number, d: Dims, out: Float64Array): number {
  const k = carScale(pathLength, d);
  if (k === 0) {
    out[0] = mid;
    return 1;
  }
  const carLength = d.carLength * k;
  const gap = d.gap * k;
  const front = mid + (trainLength(d) * k) / 2 - carLength / 2;
  for (let i = 0; i < d.cars; i++) out[i] = front - i * (carLength + gap);
  return d.cars;
}

/** Distances this close (metres) count as equal when matching a stop to its cusp (rounding only). */
const SAME_M = 0.01;

export type Placement = { drawDist: number; legLo: number; legHi: number };
const LEG = { lo: 0, hi: 0 };

/**
 * Where to draw a vehicle whose model distance is `dist` at trip time `at` (seconds). Each reversal cusp has the stop
 * that justified it (`rev.stop`, an index into `stops`): the train keeps the incoming leg until that stop's departure
 * and takes the outgoing leg from then on. Between the cusp and that stop it counts as standing at the cusp: before
 * the departure when the stop lies beyond the cusp, and from the departure on whichever side the stop is. The leg is
 * limited to the first and last stop; the midpoint is clamped by `drawDistance`. Written into `out`, no allocation.
 *
 * A stop short of the cusp: before its departure the train is placed by its own distance on the incoming leg (so it
 * rests at the incoming clamp, short of the cusp); at the departure it switches to the outgoing leg and holds there
 * until its distance passes the cusp. That pause while it covers stop-to-cusp is accepted.
 *
 * Latch: `latch[i]` (one byte per cusp, owned by the trip) records that the switch at cusp i has happened. A delay
 * update can move the stop's departure back into the future while the timing-change blend still carries the distance
 * smoothly; deciding the leg from the new times alone would flip it back (a jump of L) and forward again. With the
 * latch the leg stays switched, so (distance, leg) stays continuous: while switched, a distance sliding back to the
 * cusp is held at the outgoing clamp. The latch clears only once no blend is running, the departure lies ahead and
 * the distance is clearly back on the incoming side (where `legAt` gives the incoming leg anyway). A vehicle first
 * seen after its departure latches on its first frame, so it is placed like one that travelled there.
 */
export function placeOnPath(
  dist: number,
  at: number,
  rev: Reversals,
  stops: Timing[],
  pathLength: number,
  trainLen: number,
  out: Placement,
  latch: Uint8Array,
  blending = false,
): Placement {
  for (let i = 0; i < rev.at.length; i++) {
    const s = stops[rev.stop[i]];
    if (at >= s.dep) latch[i] = 1;
    else if (latch[i] && !blending && dist < Math.min(rev.at[i], s.dist) - SAME_M) latch[i] = 0;
  }
  let leaving = false;
  for (let i = 0; i < rev.at.length; i++) {
    const c = rev.at[i];
    const s = stops[rev.stop[i]];
    if (dist < Math.min(c, s.dist) - SAME_M || dist > Math.max(c, s.dist) + SAME_M) continue;
    leaving = latch[i] === 1;
    if (leaving || dist >= c) dist = c; // before the departure, a stop short of the cusp is on the incoming leg as it is
    break;
  }
  const leg = legAt(rev.at, pathLength, dist, leaving, LEG);
  const first = stops.length ? stops[0].dist : 0;
  const last = stops.length ? stops[stops.length - 1].dist : pathLength;
  out.legLo = Math.max(leg.lo, first);
  out.legHi = Math.max(Math.min(leg.hi, last), out.legLo);
  out.drawDist = drawDistance(dist, out.legLo, out.legHi, trainLen, pathLength);
  return out;
}
