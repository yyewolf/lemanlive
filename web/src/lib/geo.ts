export const M_PER_DEG_LAT = 111195.0802;

const RAD = Math.PI / 180;

/** Writes the lon, lat of the point `forward` metres ahead and `right` metres to the right of (lon, lat) facing `bearing`
 *  (degrees clockwise from north) at out[2i], out[2i+1]. Flat-earth: good for the tens of metres a vehicle spans. */
export function offset(
  lon: number,
  lat: number,
  bearing: number,
  forward: number,
  right: number,
  out: Float32Array | Float64Array,
  i: number,
): void {
  const b = bearing * RAD;
  const sin = Math.sin(b);
  const cos = Math.cos(b);
  const east = forward * sin + right * cos;
  const north = forward * cos - right * sin;
  out[2 * i] = lon + east / (M_PER_DEG_LAT * Math.cos(lat * RAD));
  out[2 * i + 1] = lat + north / M_PER_DEG_LAT;
}
