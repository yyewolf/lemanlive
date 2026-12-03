import type { TripDTO } from './api';
import { makePath, type PathGeom } from './path';
import { decodePolyline } from './polyline';

/**
 * The geometries of one /api/trips response. The server sends each distinct path once (`paths`) and a trip names
 * its path with `pathRef`; a trip with an inline `path` (SSE events, single-trip detail) uses that instead, so `path`
 * non-empty wins and `pathRef` is then ignored. Each referenced path is decoded and measured once, and every trip
 * with that reference gets the same `PathGeom`. That is safe because a `PathGeom` is immutable (`poseAt` only writes
 * into the caller's `out`); per-trip state (reversal latches, timings) lives in the trip, not in the geometry.
 *
 * A geometry depends on nothing but its encoded polyline (the server sends the same string for a path at every zoom
 * and in every box), so a table takes over what the table of the response before it (`prev`) had built for the same
 * string: most paths of a refetch are the ones already drawn. Only the paths of this response are kept, so the cache
 * never grows past one response.
 */
export class GeomTable {
  private geoms: (PathGeom | undefined)[];
  /** What this table has built or taken over, by encoded polyline: what the next table may take over. */
  private built = new Map<string, PathGeom>();

  constructor(
    private paths: string[] | undefined,
    private decode: (s: string) => [number, number][] = decodePolyline,
    prev?: GeomTable,
  ) {
    const n = paths?.length ?? 0;
    this.geoms = new Array<PathGeom | undefined>(n);
    if (!paths || !prev || prev.built.size === 0) return;
    for (let i = 0; i < n; i++) {
      const g = prev.built.get(paths[i]);
      if (!g) continue;
      this.geoms[i] = g;
      this.built.set(paths[i], g);
    }
  }

  geomFor(dto: TripDTO): PathGeom {
    if (dto.path) return makePath(this.decode(dto.path));
    const ref = dto.pathRef;
    const encoded = this.paths?.[ref];
    if (encoded === undefined) return makePath([]);
    let g = this.geoms[ref];
    if (!g) {
      g = this.built.get(encoded) ?? makePath(this.decode(encoded)); // the same string twice in one response
      this.geoms[ref] = g;
      this.built.set(encoded, g);
    }
    return g;
  }
}
