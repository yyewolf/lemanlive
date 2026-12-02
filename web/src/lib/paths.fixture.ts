// Test paths in metre offsets around (6, 46), shared by the unit tests (not used by the app).
export const M = 111195.0802; // metres per degree of latitude
export const KX = M * Math.cos((46 * Math.PI) / 180); // metres per degree of longitude at 46°
/** Points from metre offsets (east, north) around (6, 46). */
export const pts = (xy: [number, number][]): [number, number][] => xy.map(([x, y]) => [6 + x / KX, 46 + y / M]);

/** North 300 m, then 100 segments of 1 m turning 170° each time (heading 5°, 175°, 5°, ...), then north 300 m. */
export function zigzag(): [number, number][] {
  const xy: [number, number][] = [];
  for (let y = 0; y <= 300; y++) xy.push([0, y]);
  let [x, y] = [0, 300];
  for (let i = 0; i < 100; i++) {
    const h = ((i % 2 ? 175 : 5) * Math.PI) / 180;
    x += Math.sin(h);
    y += Math.cos(h);
    xy.push([x, y]);
  }
  const top = y;
  for (let k = 1; k <= 300; k++) xy.push([x, top + k]);
  return pts(xy);
}

/** East 1000 m in 1 m steps with a sideways join at 500 m: `len` metres north to the stop and back. */
export function eastWithJoin(len: number): [number, number][] {
  const xy: [number, number][] = [];
  for (let x = 0; x <= 500; x++) xy.push([x, 0]);
  for (let y = 1; y <= len; y++) xy.push([500, y]);
  for (let y = len - 1; y >= 0; y--) xy.push([500, y]);
  for (let x = 501; x <= 1000; x++) xy.push([x, 0]);
  return pts(xy);
}
