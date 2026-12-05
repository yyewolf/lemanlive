import type { Map as MapLibreMap } from 'maplibre-gl';

// The height of the ground under what the overlay draws. With relief on the map is a surface, and a vehicle, a stop or
// a label drawn at height 0 would sit hundreds of metres under it (Geneva is at 375 m): everything deck draws takes
// its height from here. One map, so one module: the buffers that fill positions have no map of their own.

type Source = Pick<MapLibreMap, 'getTerrain' | 'queryTerrainElevation' | 'getCameraTargetElevation'>;

let map: Source | undefined;
let on = false;
let epoch = 0;
const at: [number, number] = [0, 0];

/** Once per frame, before anything asks for a height: whether the map has relief now. */
export function groundFrame(m: Source): void {
  map = m;
  const now = !!m.getTerrain();
  if (now !== on) epoch++;
  on = now;
}

/** The heights have changed (elevation tiles arrived, relief was switched): what was drawn with the old ones is stale. */
export function groundChanged(): void {
  epoch++;
}

/** Changes whenever a height asked for before may be different now. */
export function groundEpoch(): number {
  return epoch;
}

/** Whether the map has relief this frame (heights are all 0 otherwise). */
export function groundOn(): boolean {
  return on && !!map;
}

/** Metres above sea level of the ground at a point; 0 on a flat map and where no elevation has loaded yet. */
export function groundZ(lon: number, lat: number): number {
  if (!on || !map) return 0;
  at[0] = lon;
  at[1] = lat;
  return map.queryTerrainElevation(at) ?? 0;
}

/** The height of the point the camera looks at (the centre of the view); 0 on a flat map. */
export function groundBase(): number {
  return on && map ? map.getCameraTargetElevation() : 0;
}
