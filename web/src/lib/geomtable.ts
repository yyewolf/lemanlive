import type { TripDTO } from './api';
import { makePath, type PathGeom } from './path';
import { decodePolyline } from './polyline';

/**
 * The geometries of one /api/trips response. The server sends each distinct path once (`paths`) and a trip names
 * its path with `pathRef`; a trip with an inline `path` (SSE events, single-trip detail) uses that instead, so `path`
 * non-empty wins and `pathRef` is then ignored. Each referenced path is decoded and measured once, and every trip
 * with that reference gets the same `PathGeom`. That is safe because a `PathGeom` is immutable (`poseAt` only writes
 * into the caller's `out`); per-trip state (reversal latches, timings) lives in the trip, not in the geometry.
 */
export class GeomTable {
  private geoms: (PathGeom | undefined)[];

  constructor(
    private paths: string[] | undefined,
    private decode: (s: string) => [number, number][] = decodePolyline,
  ) {
    this.geoms = new Array<PathGeom | undefined>(paths?.length ?? 0);
  }

  geomFor(dto: TripDTO): PathGeom {
    if (dto.path) return makePath(this.decode(dto.path));
    const ref = dto.pathRef;
    const encoded = this.paths?.[ref];
    if (encoded === undefined) return makePath([]);
    return (this.geoms[ref] ??= makePath(this.decode(encoded)));
  }
}
