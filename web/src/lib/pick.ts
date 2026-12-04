import type { Mode, Vehicle } from './live';

/**
 * A pickable spot of a vehicle in screen pixels: the point (x, y), or the segment from (x, y) to (x2, y2) when `x2`
 * and `y2` are set (one stretch of a long train's body), or the box centred on (x, y) reaching `hw` and `hh` either side
 * when those are set (its label). `rank` breaks ties between overlapping vehicles. `reach` is half the drawn body width
 * in pixels (3D level): the hit radius is never smaller than it.
 */
export type Candidate = {
  id: string;
  x: number;
  y: number;
  x2?: number;
  y2?: number;
  hw?: number;
  hh?: number;
  rank: number;
  reach?: number;
};

/** Distance in pixels from (px, py) to the box centred on (x, y) reaching hw and hh either side: 0 inside it. */
export function boxDistance(x: number, y: number, hw: number, hh: number, px: number, py: number): number {
  return Math.hypot(Math.max(0, Math.abs(px - x) - hw), Math.max(0, Math.abs(py - y) - hh));
}

/** Distance in pixels from (px, py) to the candidate: to its point, the nearest point of its segment, or its box. */
export function distanceTo(c: Candidate, px: number, py: number): number {
  if (c.hw !== undefined && c.hh !== undefined) return boxDistance(c.x, c.y, c.hw, c.hh, px, py);
  if (c.x2 === undefined || c.y2 === undefined) return Math.hypot(c.x - px, c.y - py);
  const dx = c.x2 - c.x;
  const dy = c.y2 - c.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.min(1, Math.max(0, ((px - c.x) * dx + (py - c.y) * dy) / len2)) : 0;
  return Math.hypot(c.x + t * dx - px, c.y + t * dy - py);
}

export const PICK_RADIUS_FINE = 20; // px
export const PICK_RADIUS_COARSE = 32; // px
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

/** Candidates within radius (or their own `reach`, when larger); nearest first, within TIE_PX ordered by rank then id. If `last` is in the
 *  list and the tap is within TIE_PX of `lastTap`, returns the one after `last` (wrapping). null if none. */
export function pickNearest(
  cands: Candidate[],
  x: number,
  y: number,
  radius: number,
  last?: { id: string; x: number; y: number },
): string | null {
  const near = cands
    .map((c) => ({ c, d: distanceTo(c, x, y) }))
    .filter((e) => e.d <= Math.max(radius, e.c.reach ?? 0))
    .sort((a, b) => a.d - b.d);
  if (!near.length) return null;
  const limit = near[0].d + TIE_PX;
  const tied = near.filter((e) => e.d <= limit).sort((a, b) => a.c.rank - b.c.rank || (a.c.id < b.c.id ? -1 : 1));
  // a vehicle may offer several candidates (one per stretch of a train): it counts once, at its nearest
  const ids = [...new Set([...tied, ...near.filter((e) => e.d > limit)].map((e) => e.c.id))];
  if (last && Math.hypot(last.x - x, last.y - y) <= TIE_PX) {
    const at = ids.indexOf(last.id);
    if (at >= 0) return ids[(at + 1) % ids.length];
  }
  return ids[0];
}
