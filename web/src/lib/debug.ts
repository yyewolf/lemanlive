import { dimsFor, drawDistance, trainLength } from './chain';
import type { Mode, Vehicle } from './live';
import { bodyColor, colorFor } from './palette';
import { makePath, type Pose } from './path';

export type SyntheticSpec = {
  id: string;
  mode: Mode;
  category: string;
  line: string;
  operator?: string;
  color?: string;
  path: [number, number][]; // lon, lat
  mid: number; // metres along the path
  alpha?: number;
};

/** A stationary vehicle on a given path, for looking at bends and colours in dev and e2e (never used in production). */
export function syntheticVehicle(s: SyntheticSpec): Vehicle {
  const dims = dimsFor(s.mode, s.category);
  const geom = makePath(s.path);
  // clamped inside the leg (the whole path) like a real vehicle's midpoint
  const drawDist = drawDistance(s.mid, 0, geom.length, trainLength(dims));
  const pose: Pose = geom.poseAt(drawDist, { lon: 0, lat: 0, bearing: 0 });
  const trip = { color: s.color, mode: s.mode, category: s.category, operator: s.operator ?? '' };
  return {
    id: s.id,
    ...pose,
    mode: s.mode,
    color: colorFor(trip),
    body: bodyColor(trip),
    line: s.line,
    alpha: s.alpha ?? 1,
    category: s.category,
    dims,
    geom,
    drawDist,
    legLo: 0,
    legHi: geom.length,
  };
}
