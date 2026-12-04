import type { PathGeom, Pose } from './path';

// Tunnels and bridges along a vehicle's path (TripDTO.structs): where the ground under the path is not its track. On
// relief the track runs straight from one end to the other, under the hill or over the valley, instead of following
// the ground; in a tunnel the cars are drawn faint, seen through the hill.

/** from, to (metres along the path), kind. */
export type Struct = readonly [number, number, number];
export type Structs = readonly Struct[];

export const TUNNEL = 1;
export const BRIDGE = 2;

/** Opacity of a car deep in a tunnel. */
export const GHOST = 0.3;
/** Metres inside a portal over which a car fades from solid to GHOST. */
export const PORTAL_M = 30;

/** The index of the span that holds `dist`, or -1. The spans are few and in order. */
export function spanAt(structs: Structs | undefined, dist: number): number {
  if (!structs) return -1;
  for (let i = 0; i < structs.length; i++) {
    const s = structs[i];
    if (dist < s[0]) return -1;
    if (dist <= s[1]) return i;
  }
  return -1;
}

/** How opaque a car centred `dist` along the path is drawn: 1 outside tunnels, easing to GHOST over PORTAL_M inside. */
export function tunnelOpacity(structs: Structs | undefined, dist: number): number {
  const i = spanAt(structs, dist);
  if (i < 0 || structs![i][2] !== TUNNEL) return 1;
  const s = structs![i];
  const k = Math.min(1, Math.max(0, Math.min(dist - s[0], s[1] - dist) / PORTAL_M));
  const e = k * k * (3 - 2 * k);
  return 1 - (1 - GHOST) * e;
}

const POSE: Pose = { lon: 0, lat: 0, bearing: 0 };

/**
 * Height (metres above sea level) of the track `dist` along `geom`: the ground there, or in a tunnel or on a bridge
 * the straight line between the ground at its two ends. `ground` gives the ground's height at a point.
 */
export function trackZ(geom: PathGeom, structs: Structs | undefined, dist: number, ground: (lon: number, lat: number) => number): number {
  const i = spanAt(structs, dist);
  if (i < 0) {
    geom.poseAt(dist, POSE);
    return ground(POSE.lon, POSE.lat);
  }
  const [from, to] = structs![i];
  geom.poseAt(from, POSE);
  const za = ground(POSE.lon, POSE.lat);
  geom.poseAt(to, POSE);
  const zb = ground(POSE.lon, POSE.lat);
  return to > from ? za + ((zb - za) * (dist - from)) / (to - from) : za;
}
