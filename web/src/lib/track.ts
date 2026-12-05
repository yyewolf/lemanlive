import type { Mode } from './live';
import { offset } from './geo';
import { chordBearing, type Pose } from './path';
import { underOpacity, type Rail } from './rail';

// The track under the trains at the models level, built like a real one: two steel rails a gauge apart, fixed on
// sleepers laid at a regular spacing, which rest on a bed of ballast with sloping shoulders. All of it follows the
// rail's smoothed profile (see Rail), so it runs flat over the bumps of the ground, under crests and over hollows.
// Only the stretch around each train is drawn, fading out at both ends; under the ground it is faint, like the cars.

/** Rail heights are the top of the rails, where the cars stand. Below it, in metres: */
export const RAIL_H = 0.17; // a rail, foot to head
export const SLEEPER_H = 0.16;
export const BALLAST_DROP = 0.25; // the ballast's top, between the sleepers
export const SHOULDER_DROP = 0.55;

/** Widths across the track (metres) for standard gauge; narrower gauges scale them. */
export const STANDARD_GAUGE = 1.435;
export const METRE_GAUGE = 1.0;
export const RAIL_HEAD_W = 0.075;
export const RAIL_FOOT_W = 0.15; // what is seen of a rail from above: the head on the web, on the foot
export const SLEEPER_L = 2.6; // across the track
export const SLEEPER_W = 0.26; // along it
export const SLEEPER_SPACING = 0.6;
export const BALLAST_W = 3.1; // the bed's top
export const SHOULDER_W = 4.6; // its foot

/** Metres of track drawn beyond each end of a train, fading out over them. */
export const TRACK_REACH_M = 250;
const STEP_M = 5;

/** Mean colours of the materials (the shaders add their grain, see track-material.ts). */
export const SHOULDER_RGB: [number, number, number] = [98, 90, 80]; // stone gone brown with dust and rust
export const BALLAST_RGB: [number, number, number] = [132, 128, 121]; // crushed granite
export const CONCRETE_RGB: [number, number, number] = [138, 135, 128];
export const TIMBER_RGB: [number, number, number] = [92, 70, 52]; // creosoted wood
export const RAIL_RGB: [number, number, number] = [192, 196, 202]; // steel

/** Sleepers of a mode's track: timber under trams and funiculars, concrete on the main lines and the metro. */
export function sleeperRgbFor(mode: Mode): [number, number, number] {
  return mode === 'tram' || mode === 'funicular' ? TIMBER_RGB : CONCRETE_RGB;
}

/** The gauge (metres between the rails) of a mode's track: metre gauge for trams and funiculars around the lake. */
export function gaugeFor(mode: Mode): number {
  return mode === 'tram' || mode === 'funicular' ? METRE_GAUGE : STANDARD_GAUGE;
}

/** Paths with a colour and width per vertex (binary PathLayer data); reused arrays, grown by doubling. */
export class PathBuffers {
  count = 0;
  vertices = 0;
  startIndices = new Uint32Array(64);
  positions = new Float64Array(0);
  colors = new Uint8Array(0);
  widths = new Float32Array(0);

  clear(): void {
    this.count = 0;
    this.vertices = 0;
  }

  /** Starts a path of `n` vertices, to be given by `push`. */
  begin(n: number): void {
    if (this.count + 2 > this.startIndices.length) {
      const s = new Uint32Array(2 * this.startIndices.length);
      s.set(this.startIndices.subarray(0, this.count + 1));
      this.startIndices = s;
    }
    const need = this.vertices + n;
    if (need > this.widths.length) {
      let cap = Math.max(256, this.widths.length);
      while (cap < need) cap *= 2;
      const p = new Float64Array(cap * 3);
      const c = new Uint8Array(cap * 4);
      const w = new Float32Array(cap);
      p.set(this.positions.subarray(0, this.vertices * 3));
      c.set(this.colors.subarray(0, this.vertices * 4));
      w.set(this.widths.subarray(0, this.vertices));
      this.positions = p;
      this.colors = c;
      this.widths = w;
    }
    this.startIndices[this.count] = this.vertices;
  }

  /** Multiplies every colour pushed: the light on an upward face (see faceMultiplier), so the track dims at night. */
  light = 1;

  push(lon: number, lat: number, z: number, rgb: readonly number[], alpha: number, width: number): void {
    const v = this.vertices++;
    const k = this.light;
    this.positions[v * 3] = lon;
    this.positions[v * 3 + 1] = lat;
    this.positions[v * 3 + 2] = z;
    this.colors[v * 4] = Math.min(255, Math.round(rgb[0] * k));
    this.colors[v * 4 + 1] = Math.min(255, Math.round(rgb[1] * k));
    this.colors[v * 4 + 2] = Math.min(255, Math.round(rgb[2] * k));
    this.colors[v * 4 + 3] = alpha;
    this.widths[v] = width;
  }

  end(): void {
    this.count++;
    this.startIndices[this.count] = this.vertices;
  }
}

/** Sleepers as mesh instances: position, orientation (pitch, yaw, roll as deck takes them), scale, colour. */
export class SleeperBuffers {
  count = 0;
  positions = new Float64Array(0);
  orientations = new Float32Array(0);
  scales = new Float32Array(0);
  colors = new Uint8Array(0);

  clear(): void {
    this.count = 0;
  }

  push(lon: number, lat: number, z: number, bearing: number, grade: number, across: number, rgb: readonly number[], shade: number, alpha: number): void {
    if (this.count + 1 > this.colors.length / 4) {
      const cap = Math.max(1024, (this.colors.length / 4) * 2);
      const grow = <T extends Float64Array | Float32Array | Uint8Array>(a: T, k: number, make: (n: number) => T) => {
        const b = make(cap * k);
        b.set(a.subarray(0, this.count * k));
        return b;
      };
      this.positions = grow(this.positions, 3, (n) => new Float64Array(n));
      this.orientations = grow(this.orientations, 3, (n) => new Float32Array(n));
      this.scales = grow(this.scales, 3, (n) => new Float32Array(n));
      this.colors = grow(this.colors, 4, (n) => new Uint8Array(n));
    }
    const n = this.count++;
    this.positions[n * 3] = lon;
    this.positions[n * 3 + 1] = lat;
    this.positions[n * 3 + 2] = z;
    this.orientations[n * 3] = 0;
    this.orientations[n * 3 + 1] = -bearing; // as yawFor: deck turns counter-clockwise, bearings run clockwise
    this.orientations[n * 3 + 2] = grade;
    this.scales[n * 3] = across;
    this.scales[n * 3 + 1] = 1;
    this.scales[n * 3 + 2] = 1;
    this.colors[n * 4] = Math.min(255, Math.round(rgb[0] * shade));
    this.colors[n * 4 + 1] = Math.min(255, Math.round(rgb[1] * shade));
    this.colors[n * 4 + 2] = Math.min(255, Math.round(rgb[2] * shade));
    this.colors[n * 4 + 3] = alpha;
  }
}

type Ground = (lon: number, lat: number) => number;

/** Where sleepers are drawn: only near the point the camera looks at, and only when they are a few pixels apart. */
export type SleeperWindow = { lon: number; lat: number; radius: number } | null;

const M_PER_DEG = 111_195.08;

/** The track of every train of a frame: shoulders, ballast, sleepers, rails, each drawn as one layer. */
export class Track {
  readonly shoulder = new PathBuffers();
  readonly ballast = new PathBuffers();
  readonly rails = new PathBuffers();
  readonly sleepers = new SleeperBuffers();
  private pose: Pose = { lon: 0, lat: 0, bearing: 0 };
  private side = new Float64Array(2);
  // per vertex of the stretch being added: the two rails' points and alphas, laid out after its centre line
  private left = new Float64Array(0);
  private right = new Float64Array(0);
  private alphas = new Uint8Array(0);

  /** The light on the flat parts (shoulders, ballast, rails); the sleepers are meshes, lit by deck. */
  setLight(k: number): void {
    this.shoulder.light = this.ballast.light = this.rails.light = k;
  }

  clear(): void {
    this.shoulder.clear();
    this.ballast.clear();
    this.rails.clear();
    this.sleepers.clear();
  }

  /**
   * The track of `rail` from `lo` to `hi` metres along its path (a train's rear and front), and `TRACK_REACH_M` beyond.
   * `widen` scales it across as the cars are widened (see widthBoost), so a train never overhangs its rails.
   */
  add(rail: Rail, mode: Mode, lo: number, hi: number, alpha: number, ground: Ground, widen = 1, sleepers: SleeperWindow = null): void {
    const geom = rail.geom;
    const from = Math.max(0, lo - TRACK_REACH_M);
    const to = Math.min(geom.length, hi + TRACK_REACH_M);
    if (!(to > from)) return;
    const gauge = gaugeFor(mode);
    const across = (gauge / STANDARD_GAUGE) * widen;
    const half = ((gauge + RAIL_HEAD_W) / 2) * widen;
    // vertices at whole multiples of STEP_M along the path, and at the two ends: the materials' grain is laid out
    // from each vertex (see track-material.ts), so it stays where it is on the ground as the train moves
    const k0 = Math.floor(from / STEP_M) + 1;
    const k1 = Math.ceil(to / STEP_M) - 1;
    const n = Math.max(0, k1 - k0 + 1) + 2;
    const distAt = (i: number) => (i === 0 ? from : i === n - 1 ? to : (k0 + i - 1) * STEP_M);
    if (this.left.length < n * 3) {
      this.left = new Float64Array(n * 6);
      this.right = new Float64Array(n * 6);
      this.alphas = new Uint8Array(n * 2);
    }
    this.shoulder.begin(n);
    this.ballast.begin(n);
    const opacity = (d: number, lon: number, lat: number, z: number) => {
      const out = d < lo ? (lo - d) / TRACK_REACH_M : d > hi ? (d - hi) / TRACK_REACH_M : 0;
      const e = 1 - Math.min(1, out);
      return alpha * e * e * (3 - 2 * e) * underOpacity(ground(lon, lat) - z);
    };
    for (let i = 0; i < n; i++) {
      const d = distAt(i);
      geom.poseAt(d, this.pose);
      const { lon, lat } = this.pose;
      const bearing = chordBearing(geom, d, STEP_M);
      const z = rail.z(d);
      const a = Math.round(255 * opacity(d, lon, lat, z));
      this.shoulder.push(lon, lat, z - SHOULDER_DROP, SHOULDER_RGB, a, SHOULDER_W * across);
      this.ballast.push(lon, lat, z - BALLAST_DROP, BALLAST_RGB, a, BALLAST_W * across);
      offset(lon, lat, bearing, 0, -half, this.side, 0);
      this.left[i * 3] = this.side[0];
      this.left[i * 3 + 1] = this.side[1];
      this.left[i * 3 + 2] = z;
      offset(lon, lat, bearing, 0, half, this.side, 0);
      this.right[i * 3] = this.side[0];
      this.right[i * 3 + 1] = this.side[1];
      this.right[i * 3 + 2] = z;
      this.alphas[i] = a;
    }
    this.shoulder.end();
    this.ballast.end();
    for (const line of [this.left, this.right]) {
      this.rails.begin(n);
      for (let i = 0; i < n; i++) this.rails.push(line[i * 3], line[i * 3 + 1], line[i * 3 + 2], RAIL_RGB, this.alphas[i], RAIL_FOOT_W * widen);
      this.rails.end();
    }
    if (sleepers) this.addSleepers(rail, from, to, opacity, across, sleeperRgbFor(mode), sleepers);
  }

  /** Sleepers every SLEEPER_SPACING metres from the start of the path, so they stay put as the train passes over them. */
  private addSleepers(rail: Rail, from: number, to: number, opacity: (d: number, lon: number, lat: number, z: number) => number, across: number, rgb: readonly number[], w: NonNullable<SleeperWindow>): void {
    const cosLat = Math.cos((w.lat * Math.PI) / 180);
    const r2 = (w.radius / M_PER_DEG) ** 2;
    for (let k = Math.ceil(from / SLEEPER_SPACING); k * SLEEPER_SPACING <= to; k++) {
      const d = k * SLEEPER_SPACING;
      rail.geom.poseAt(d, this.pose);
      const { lon, lat } = this.pose;
      const dx = (lon - w.lon) * cosLat;
      const dy = lat - w.lat;
      if (dx * dx + dy * dy > r2) continue;
      const z = rail.z(d);
      const a = Math.round(255 * opacity(d, lon, lat, z));
      if (a === 0) continue;
      const grade = (Math.atan2(rail.z(d + 1) - rail.z(d - 1), 2) * 180) / Math.PI;
      // each one weathered a little differently, the same every frame
      const shade = 0.92 + 0.12 * ((Math.sin(k * 12.9898) * 43758.5453) % 1 + 1) % 1;
      this.sleepers.push(lon, lat, z - RAIL_H - SLEEPER_H, chordBearing(rail.geom, d, 1), grade, across, rgb, shade, a);
    }
  }
}

/** A sleeper: a box SLEEPER_L across (X), SLEEPER_W along (Y), SLEEPER_H high from its base (Z), with face normals. */
export function sleeperMesh(): { positions: Float32Array; normals: Float32Array; indices: Uint16Array } {
  const x = SLEEPER_L / 2;
  const y = SLEEPER_W / 2;
  const h = SLEEPER_H;
  // each face: its normal and its four corners, counter-clockwise seen from outside
  const faces: [number[], number[][]][] = [
    [[0, 0, 1], [[-x, -y, h], [x, -y, h], [x, y, h], [-x, y, h]]],
    [[0, 0, -1], [[-x, y, 0], [x, y, 0], [x, -y, 0], [-x, -y, 0]]],
    [[1, 0, 0], [[x, -y, 0], [x, y, 0], [x, y, h], [x, -y, h]]],
    [[-1, 0, 0], [[-x, y, 0], [-x, -y, 0], [-x, -y, h], [-x, y, h]]],
    [[0, 1, 0], [[x, y, 0], [-x, y, 0], [-x, y, h], [x, y, h]]],
    [[0, -1, 0], [[-x, -y, 0], [x, -y, 0], [x, -y, h], [-x, -y, h]]],
  ];
  const positions = new Float32Array(24 * 3);
  const normals = new Float32Array(24 * 3);
  const indices = new Uint16Array(36);
  faces.forEach(([nrm, corners], f) => {
    corners.forEach((c, j) => {
      positions.set(c, (f * 4 + j) * 3);
      normals.set(nrm, (f * 4 + j) * 3);
    });
    indices.set([f * 4, f * 4 + 1, f * 4 + 2, f * 4, f * 4 + 2, f * 4 + 3], f * 6);
  });
  return { positions, normals, indices };
}
