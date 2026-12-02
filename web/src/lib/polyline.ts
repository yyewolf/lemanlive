const EARTH_RADIUS = 6371008.8; // metres, same as the Go server
const RAD = Math.PI / 180;

/** Decodes a precision-5 Google polyline into [lon, lat] points. */
export function decodePolyline(s: string): [number, number][] {
  const out: [number, number][] = [];
  let i = 0;
  let lat = 0;
  let lon = 0;
  const next = (): number => {
    let result = 0;
    let shift = 0;
    let b: number;
    do {
      b = s.charCodeAt(i++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && i < s.length);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < s.length) {
    lat += next();
    lon += next();
    out.push([lon / 1e5, lat / 1e5]);
  }
  return out;
}

function haversine(a: [number, number], b: [number, number]): number {
  const dLat = (b[1] - a[1]) * RAD;
  const dLon = (b[0] - a[0]) * RAD;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS * Math.asin(Math.sqrt(h));
}

/** Initial bearing from a to b in degrees clockwise from north, 0..360. */
function bearing(a: [number, number], b: [number, number]): number {
  const dLon = (b[0] - a[0]) * RAD;
  const y = Math.sin(dLon) * Math.cos(b[1] * RAD);
  const x =
    Math.cos(a[1] * RAD) * Math.sin(b[1] * RAD) -
    Math.sin(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.cos(dLon);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}

/**
 * Builds a sampler over cumulative haversine metres along the path. Distances
 * outside the path clamp to its ends.
 */
export function makeSampler(
  path: [number, number][],
): (dist: number) => { lon: number; lat: number; bearing: number } {
  const cum: number[] = [0];
  for (let i = 1; i < path.length; i++) cum.push(cum[i - 1] + haversine(path[i - 1], path[i]));

  return (dist) => {
    if (path.length === 0) return { lon: 0, lat: 0, bearing: 0 };
    if (path.length === 1) return { lon: path[0][0], lat: path[0][1], bearing: 0 };
    const d = Math.min(Math.max(dist, 0), cum[cum.length - 1]);
    // binary search for the segment [lo, lo+1] containing d
    let lo = 0;
    let hi = cum.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= d) lo = mid;
      else hi = mid;
    }
    const a = path[lo];
    const b = path[lo + 1];
    const seg = cum[lo + 1] - cum[lo];
    const f = seg > 0 ? (d - cum[lo]) / seg : 0;
    return { lon: a[0] + f * (b[0] - a[0]), lat: a[1] + f * (b[1] - a[1]), bearing: bearing(a, b) };
  };
}
