import { carDistances, carLengthOn, type Dims } from './chain';
import type { PathGeom, Pose } from './path';

/**
 * Offset in pixels from a vehicle's centre to the centre of its label, so that the label's box (`boxW` x `boxH`) clears a
 * body of half-width `half` whose direction on screen is (dx, dy): above a body that runs sideways, beside one that runs
 * up and down, along the body's upward normal in between. Never nearer than `least` px. Written into `out`.
 */
export function labelOffset(dx: number, dy: number, half: number, boxW: number, boxH: number, gap: number, least: number, out: [number, number]): [number, number] {
  const len = Math.hypot(dx, dy);
  let nx = 0;
  let ny = -1;
  if (len > 1e-9) {
    nx = -dy / len;
    ny = dx / len;
    if (ny > 0 || (ny === 0 && nx < 0)) {
      nx = -nx;
      ny = -ny;
    }
  }
  const d = Math.max(least, half + gap + (boxW / 2) * Math.abs(nx) + (boxH / 2) * Math.abs(ny));
  out[0] = nx * d + 0; // + 0: never -0
  out[1] = ny * d + 0;
  return out;
}

type Body = { drawDist: number; geom: PathGeom; dims: Dims };

/**
 * The body centreline of a vehicle as lon/lat pairs: the front end (half a car ahead of the first car centre), every car
 * centre, the rear end (half a car behind the last): `count` = cars + 2 points. The selected vehicle's label is placed
 * clear of it (see `labelOffset`). The array is reused and grows by doubling; only its first `2 * count` numbers are
 * meaningful.
 */
export class BodyLine {
  count = 0;
  points = new Float64Array(0);
  private dist = new Float64Array(16);
  private pose: Pose = { lon: 0, lat: 0, bearing: 0 };

  fill(v: Body): number {
    const n = v.dims.cars;
    if (this.dist.length < n) this.dist = new Float64Array(n);
    const k = carDistances(v.drawDist, v.geom.length, v.dims, this.dist);
    const half = carLengthOn(v.geom.length, v.dims) / 2;
    const count = k + 2;
    if (this.points.length < count * 2) {
      let cap = Math.max(32, this.points.length);
      while (cap < count * 2) cap *= 2;
      this.points = new Float64Array(cap);
    }
    const p = this.pose;
    const out = this.points;
    for (let i = 0; i < count; i++) {
      const at = i === 0 ? this.dist[0] + half : i === count - 1 ? this.dist[k - 1] - half : this.dist[i - 1];
      v.geom.poseAt(at, p);
      out[i * 2] = p.lon;
      out[i * 2 + 1] = p.lat;
    }
    this.count = count;
    return count;
  }
}
