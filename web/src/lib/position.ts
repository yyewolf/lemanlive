// Same semantics as internal/position (Go).
import type { Mode } from './live';

export type Timing = { arr: number; dep: number; dist: number };

/** Maps linear progress 0..1 to eased progress: 3t² - 2t³. */
export function ease(t: number): number {
  return 3 * t * t - 2 * t * t * t;
}

export type At = { dist: number; ok: boolean };

/**
 * Metres along the path at time now. ok is false before the first dep or after
 * the last arr; dist is then clamped to the first or last stop's dist. Between
 * two stops the vehicle speeds up at `accel` (m/s²), cruises and brakes at the
 * same rate; a leg too short in time for that speeds up for its first half and
 * brakes for the second.
 */
export function distanceAt(stops: Timing[], now: number, accel: number): At {
  return distanceInto(stops, now, accel, { dist: 0, ok: false });
}

/** `distanceAt` written into `out` (no allocation). */
export function distanceInto(stops: Timing[], now: number, accel: number, out: At): At {
  out.ok = false;
  out.dist = 0;
  if (stops.length === 0) return out;
  if (now < stops[0].dep) {
    out.dist = stops[0].dist;
    return out;
  }
  const last = stops[stops.length - 1];
  if (now > last.arr) {
    out.dist = last.dist;
    return out;
  }
  for (let i = 0; i < stops.length; i++) {
    const s = stops[i];
    if (now >= s.arr && now <= s.dep) {
      out.dist = s.dist;
      out.ok = true;
      return out;
    }
    if (i + 1 < stops.length) {
      const next = stops[i + 1];
      if (now > s.dep && now < next.arr) {
        out.dist = s.dist + covered(next.dist - s.dist, next.arr - s.dep, now - s.dep, accel);
        out.ok = true;
        return out;
      }
    }
  }
  return out;
}

/** Drawn departures trail the predicted ones by this much at most (see `lagged`)... */
export const DEPART_LAG_S = 30;
/** ... and by no more than this share of the run to the next stop. */
export const DEPART_LAG_SHARE = 0.25;

/**
 * Delayed departures for drawing: each stop (but the last) is left `maxLag` seconds after `eff` says, or `share` of
 * the time to the next arrival if that is less; the arrivals stay. A late departure shows in the realtime feed only
 * once the train has stayed past it (the delay grows while it waits); drawn this way the vehicle has hardly moved when
 * that news comes, so it need not be taken back. Apply before `motion`, which keeps the shortened legs drivable.
 */
export function lagged(eff: Timing[], maxLag = DEPART_LAG_S, share = DEPART_LAG_SHARE): Timing[] {
  return eff.map((s, i) => {
    if (i + 1 >= eff.length) return s;
    const lag = Math.max(0, Math.min(maxLag, (eff[i + 1].arr - s.dep) * share));
    return { arr: s.arr, dep: s.dep + lag, dist: s.dist };
  });
}

/**
 * The first time from `from` on at which `stops` (driven at `accel`) reach `dist` metres, by bisection (distance never
 * decreases with time), or Infinity if they never do.
 */
export function timeToReach(stops: Timing[], from: number, dist: number, accel: number): number {
  if (stops.length === 0) return Infinity;
  const end = stops[stops.length - 1].arr;
  if (distanceAt(stops, from, accel).dist >= dist) return from;
  if (from >= end || stops[stops.length - 1].dist < dist) return Infinity;
  let lo = from;
  let hi = end;
  for (let i = 0; i < 40 && hi - lo > 0.05; i++) {
    const mid = (lo + hi) / 2;
    if (distanceAt(stops, mid, accel).dist >= dist) hi = mid;
    else lo = mid;
  }
  return hi;
}

/** How far into a leg of `d` metres (signed) driven in `total` seconds the vehicle is after `elapsed` seconds. */
function covered(d: number, total: number, elapsed: number, accel: number): number {
  const length = Math.abs(d);
  if (length === 0) return 0;
  let ramp = total / 2;
  let peak = (2 * length) / total;
  const disc = accel * accel * total * total - 4 * accel * length;
  if (accel > 0 && disc >= 0) {
    peak = (accel * total - Math.sqrt(disc)) / 2;
    ramp = peak / accel;
  }
  const left = total - elapsed;
  let c: number;
  if (elapsed < ramp) c = (peak * elapsed * elapsed) / (2 * ramp);
  else if (left < ramp) c = length - (peak * left * left) / (2 * ramp);
  else c = peak * (elapsed - ramp / 2);
  return d < 0 ? -c : c;
}

/** How a kind of vehicle is drawn moving. */
export type Profile = {
  accel: number; // m/s², speeding up and braking
  maxSpeed: number; // m/s; a timetable asking for more is re-spread (see `motion`)
  dwell: number; // seconds held at a stop the timetable gives no dwell
};

// The same table is in internal/position/motion.go: change both together.
const PROFILES: Record<Mode, Profile> = {
  rail: { accel: 0.5, maxSpeed: 90, dwell: 20 },
  tram: { accel: 1, maxSpeed: 20, dwell: 15 },
  metro: { accel: 1, maxSpeed: 25, dwell: 15 },
  bus: { accel: 1, maxSpeed: 28, dwell: 12 },
  boat: { accel: 0.2, maxSpeed: 15, dwell: 0 },
  funicular: { accel: 0.5, maxSpeed: 12, dwell: 0 },
  cablecar: { accel: 0.5, maxSpeed: 12, dwell: 0 },
};

/** The profile of a mode (the bus's for an unknown one). */
export function profileOf(mode: Mode): Profile {
  return PROFILES[mode] ?? PROFILES.bus;
}

/** The most of a leg's time a made-up dwell may take. */
const DWELL_SHARE = 0.15;

/** The least time a leg of `d` metres takes from standstill to standstill. */
function minTime(p: Profile, d: number): number {
  d = Math.abs(d);
  if (!(p.accel > 0) || !(p.maxSpeed > 0)) return 0;
  if (d >= (p.maxSpeed * p.maxSpeed) / p.accel) return d / p.maxSpeed + p.maxSpeed / p.accel;
  return 2 * Math.sqrt(d / p.accel);
}

/**
 * Turns timings (delays applied) into the movement to draw; same semantics as Motion in internal/position. The
 * published times stay what panels show; these are only for the position.
 *
 * Timetables are in whole minutes, so two stops often share a minute and the leg between them has no time at all.
 * Each leg gets at least the time the profile needs to drive it, taken from the neighbouring legs by moving the stops
 * in between as little as possible (the first departure and the last arrival stay). A trip that cannot be driven in
 * its time at all is left as published. Then a stop with less dwell than the profile's gets the difference by
 * arriving earlier, out of the time the leg into it can spare and at most 15 % of it; the last stop is left alone.
 */
export function motion(eff: Timing[], p: Profile): Timing[] {
  const out = eff.map((s) => ({ arr: s.arr, dep: s.dep, dist: s.dist }));
  if (out.length < 2) return out;
  respread(out, p);
  for (let i = 1; i < out.length - 1; i++) {
    const s = out[i];
    const leg = s.arr - out[i - 1].dep;
    const spare = leg - minTime(p, s.dist - out[i - 1].dist);
    const w = Math.min(p.dwell - (s.dep - s.arr), DWELL_SHARE * leg, spare);
    if (w > 0) s.arr -= w;
  }
  return out;
}

/**
 * Gives every leg its minimum time. The events of a trip are its departures and arrivals in order, 2n-2 of them:
 * event 2i-1 is the arrival at stop i and event 2i its departure. With need[k] the least time from the first event to
 * event k, the slack time[k]-need[k] has to be non-decreasing: the closest such sequence is found by pooling adjacent
 * violators.
 */
function respread(stops: Timing[], p: Profile): void {
  const m = 2 * stops.length - 2;
  const get = (k: number) => (k % 2 === 1 ? stops[(k + 1) / 2].arr : stops[k / 2].dep);
  const need = new Float64Array(m);
  let sorted = true;
  for (let k = 1; k < m; k++) {
    need[k] = need[k - 1];
    if (k % 2 === 1) {
      const i = (k + 1) / 2;
      need[k] += minTime(p, stops[i].dist - stops[i - 1].dist);
    }
    if (get(k) - need[k] < get(k - 1) - need[k - 1]) sorted = false;
  }
  if (sorted) return;
  const low = get(0);
  const high = get(m - 1) - need[m - 1];
  if (high < low) return;
  const pools: { from: number; to: number; sum: number }[] = [];
  for (let k = 1; k < m - 1; k++) {
    pools.push({ from: k, to: k, sum: get(k) - need[k] });
    while (pools.length > 1) {
      const a = pools[pools.length - 2];
      const b = pools[pools.length - 1];
      if (a.sum / (a.to - a.from + 1) <= b.sum / (b.to - b.from + 1)) break;
      a.to = b.to;
      a.sum += b.sum;
      pools.pop();
    }
  }
  for (const q of pools) {
    const level = Math.max(low, Math.min(high, q.sum / (q.to - q.from + 1)));
    for (let k = q.from; k <= q.to; k++) {
      if (k % 2 === 1) stops[(k + 1) / 2].arr = level + need[k];
      else stops[k / 2].dep = level + need[k];
    }
  }
}

/**
 * Applies per-stop delays ([arrDelay, depDelay] seconds) and forces times to be
 * non-decreasing. Missing or wrong-length delays mean no delays.
 */
export function effective(sched: Timing[], delays: [number, number][] | undefined): Timing[] {
  const usable = delays !== undefined && delays.length === sched.length;
  let prev = -Infinity;
  return sched.map((s, i) => {
    let arr = s.arr + (usable ? delays[i][0] : 0);
    let dep = s.dep + (usable ? delays[i][1] : 0);
    if (arr < prev) arr = prev;
    if (dep < arr) dep = arr;
    prev = dep;
    return { arr, dep, dist: s.dist };
  });
}
