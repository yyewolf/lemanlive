import type { Mode, Vehicle } from './live';

/** A vehicle point in screen pixels. `rank` breaks ties between overlapping vehicles. */
export type Candidate = { id: string; x: number; y: number; rank: number };

export const PICK_RADIUS_FINE = 16; // px
export const PICK_RADIUS_COARSE = 28; // px
export const TIE_PX = 4;

export const MODE_RANK: Record<Mode, number> = {
  rail: 0,
  boat: 1,
  tram: 2,
  metro: 3,
  funicular: 4,
  cablecar: 5,
  bus: 6,
};

/** Candidates within radius; nearest first, within TIE_PX ordered by rank then id. If `last` is in the
 *  list and the tap is within TIE_PX of `lastTap`, returns the one after `last` (wrapping). null if none. */
export function pickNearest(
  cands: Candidate[],
  x: number,
  y: number,
  radius: number,
  last?: { id: string; x: number; y: number },
): string | null {
  const near = cands
    .map((c) => ({ c, d: Math.hypot(c.x - x, c.y - y) }))
    .filter((e) => e.d <= radius)
    .sort((a, b) => a.d - b.d);
  if (!near.length) return null;
  const limit = near[0].d + TIE_PX;
  const tied = near.filter((e) => e.d <= limit).sort((a, b) => a.c.rank - b.c.rank || (a.c.id < b.c.id ? -1 : 1));
  const ids = [...tied, ...near.filter((e) => e.d > limit)].map((e) => e.c.id);
  if (last && Math.hypot(last.x - x, last.y - y) <= TIE_PX) {
    const at = ids.indexOf(last.id);
    if (at >= 0) return ids[(at + 1) % ids.length];
  }
  return ids[0];
}

/** Vehicles that can be picked, as screen points. Faded-out vehicles (silent server) are skipped. */
export function candidatesFrom(
  vehicles: Pick<Vehicle, 'id' | 'lon' | 'lat' | 'mode' | 'alpha'>[],
  project: (lon: number, lat: number) => { x: number; y: number },
): Candidate[] {
  const out: Candidate[] = [];
  for (const v of vehicles) {
    if (v.alpha < 0.05) continue;
    const p = project(v.lon, v.lat);
    out.push({ id: v.id, x: p.x, y: p.y, rank: MODE_RANK[v.mode] });
  }
  return out;
}
