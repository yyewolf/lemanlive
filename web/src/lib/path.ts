const EARTH_RADIUS = 6371008.8; // metres, same as the Go server
const RAD = Math.PI / 180;
const CUSP_DEG = 150;

export type Pose = { lon: number; lat: number; bearing: number }; // bearing deg clockwise from north, 0..360

export interface PathGeom {
  readonly length: number; // metres
  readonly cusps: Float64Array; // distances where the path reverses (turn > 150°)
  poseAt(dist: number, out: Pose): Pose; // clamps dist to [0, length]; writes into out
}

function haversine(a: [number, number], b: [number, number]): number {
  const dLat = (b[1] - a[1]) * RAD;
  const dLon = (b[0] - a[0]) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS * Math.asin(Math.sqrt(h));
}

/** Initial bearing from a to b in degrees clockwise from north, 0..360. */
function bearingOf(a: [number, number], b: [number, number]): number {
  const dLon = (b[0] - a[0]) * RAD;
  const y = Math.sin(dLon) * Math.cos(b[1] * RAD);
  const x = Math.cos(a[1] * RAD) * Math.sin(b[1] * RAD) - Math.sin(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.cos(dLon);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}

/**
 * Builds a path over cumulative haversine metres. Zero-length segments keep the
 * heading of the last real segment (the first real one when leading), so a
 * vehicle never turns north while dwelling. Only a path with no real segment
 * has bearing 0.
 */
export function makePath(points: [number, number][]): PathGeom {
  const n = points.length;
  const cum = new Float64Array(n);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + haversine(points[i - 1], points[i]);
  const segs = Math.max(n - 1, 0);
  const real = (i: number) => cum[i + 1] > cum[i];

  const bearings = new Float64Array(segs);
  let first = -1;
  for (let i = 0; i < segs; i++) {
    if (real(i)) {
      first = i;
      break;
    }
  }
  let heading = first >= 0 ? bearingOf(points[first], points[first + 1]) : 0;
  for (let i = 0; i < segs; i++) {
    if (real(i)) heading = bearingOf(points[i], points[i + 1]);
    bearings[i] = heading;
  }

  const cusps: number[] = [];
  let prev = -1; // previous real segment
  for (let i = 0; i < segs; i++) {
    if (!real(i)) continue;
    if (prev >= 0) {
      const turn = Math.abs(((bearings[i] - bearings[prev] + 540) % 360) - 180);
      if (turn > CUSP_DEG) cusps.push(cum[i]);
    }
    prev = i;
  }

  const length = n > 0 ? cum[n - 1] : 0;
  return {
    length,
    cusps: Float64Array.from(cusps),
    poseAt(dist, out) {
      if (n === 0) {
        out.lon = 0;
        out.lat = 0;
        out.bearing = 0;
        return out;
      }
      if (n === 1) {
        out.lon = points[0][0];
        out.lat = points[0][1];
        out.bearing = 0;
        return out;
      }
      const d = Math.min(Math.max(dist, 0), length);
      // last segment i with cum[i] <= d, so a vertex belongs to the outgoing segment
      let lo = 0;
      let hi = segs - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (cum[mid] <= d) lo = mid;
        else hi = mid - 1;
      }
      const a = points[lo];
      const b = points[lo + 1];
      const seg = cum[lo + 1] - cum[lo];
      const f = seg > 0 ? (d - cum[lo]) / seg : 0;
      out.lon = a[0] + f * (b[0] - a[0]);
      out.lat = a[1] + f * (b[1] - a[1]);
      out.bearing = bearings[lo];
      return out;
    },
  };
}
