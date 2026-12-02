// Same semantics as internal/position (Go).
export type Timing = { arr: number; dep: number; dist: number };

/** Maps linear progress 0..1 to eased progress: 3t² - 2t³. */
export function ease(t: number): number {
  return 3 * t * t - 2 * t * t * t;
}

/**
 * Metres along the path at time now. ok is false before the first dep or after
 * the last arr; dist is then clamped to the first or last stop's dist.
 */
export function distanceAt(stops: Timing[], now: number): { dist: number; ok: boolean } {
  if (stops.length === 0) return { dist: 0, ok: false };
  if (now < stops[0].dep) return { dist: stops[0].dist, ok: false };
  const last = stops[stops.length - 1];
  if (now > last.arr) return { dist: last.dist, ok: false };
  for (let i = 0; i < stops.length; i++) {
    const s = stops[i];
    if (now >= s.arr && now <= s.dep) return { dist: s.dist, ok: true };
    if (i + 1 < stops.length) {
      const next = stops[i + 1];
      if (now > s.dep && now < next.arr) {
        const progress = (now - s.dep) / (next.arr - s.dep);
        return { dist: s.dist + ease(progress) * (next.dist - s.dist), ok: true };
      }
    }
  }
  return { dist: 0, ok: false };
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
