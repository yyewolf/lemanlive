import { dimsFor, drawDistance, trainLength } from './chain';
import type { Mode, Vehicle } from './live';
import { vehicleColor } from './palette';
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
  /** Metres per second along the path (debug and perf runs); the vehicle wraps round inside the path. */
  speed?: number;
};

/** A vehicle on a given path, for looking at bends and colours in dev and e2e (never used in production); it stands
 *  at `mid` unless `speed` is set (see `moveSynthetic`). */
export function syntheticVehicle(s: SyntheticSpec): Vehicle {
  const dims = dimsFor(s.mode, s.category);
  const geom = makePath(s.path);
  // clamped inside the leg (the whole path) like a real vehicle's midpoint
  const drawDist = drawDistance(s.mid, 0, geom.length, trainLength(dims), geom.length);
  const pose: Pose = geom.poseAt(drawDist, { lon: 0, lat: 0, bearing: 0 });
  const trip = { color: s.color, mode: s.mode, line: s.line, category: s.category, operator: s.operator ?? '' };
  return {
    id: s.id,
    ...pose,
    mode: s.mode,
    rgb: vehicleColor(trip),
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

/** Moves a synthetic vehicle `elapsedSec` seconds of `s.speed` from its `mid`, wrapping inside the path. */
export function moveSynthetic(v: Vehicle, s: SyntheticSpec, elapsedSec: number, pose: Pose): void {
  if (!s.speed) return;
  const half = trainLength(v.dims) / 2;
  const span = v.geom.length - 2 * half;
  if (span <= 0) return;
  const run = (((s.mid - half + s.speed * elapsedSec) % span) + span) % span;
  v.drawDist = half + run;
  v.geom.poseAt(v.drawDist, pose);
  v.lon = pose.lon;
  v.lat = pose.lat;
  v.bearing = pose.bearing;
}

/** The basemap choice, per imagery layer `visible`, `none` or `absent` (not added yet), and how many of the style's own layers
 *  are hidden: the debug hook's `basemap()`. */
export function basemapState(
  map: {
    getLayer: (id: string) => unknown;
    getLayoutProperty: (id: string, p: 'visibility') => unknown;
    getStyle: () => { layers: { id: string }[] };
  },
  basemap: string,
): { basemap: string; swisstopo: string; ign: string; hidden: number } {
  const layer = (id: string) => (map.getLayer(id) ? String(map.getLayoutProperty(id, 'visibility') ?? 'visible') : 'absent');
  const hidden = map.getStyle().layers.filter((l) => !l.id.startsWith('aerial-') && map.getLayoutProperty(l.id, 'visibility') === 'none').length;
  return { basemap, swisstopo: layer('aerial-swisstopo'), ign: layer('aerial-ign'), hidden };
}
