import type { Mode } from './live';

/** Metres for X (across) and Z (up); Y is a unit length (-0.5 tail .. +0.5 nose) that the layer scales to the car length. */
export type Mesh = { positions: Float32Array; normals: Float32Array; indices: Uint16Array };
export type Kind = 'railcar' | 'tramcar' | 'bus' | 'boat' | 'small';

/** Where a car sits in its train: a nose (tapered end) only on the outer ends of the first and last car. */
export type Variant = 'single' | 'head' | 'middle' | 'tail';
export const VARIANTS: Variant[] = ['single', 'head', 'middle', 'tail'];

export const KINDS: Kind[] = ['railcar', 'tramcar', 'bus', 'boat', 'small'];

/** Width, height and the length of the tapered ends, all in metres. */
const SIZE: Record<Kind, { w: number; h: number; end: number }> = {
  railcar: { w: 2.9, h: 4.2, end: 1.8 },
  tramcar: { w: 2.4, h: 3.5, end: 1.2 },
  bus: { w: 2.55, h: 3.2, end: 0.6 },
  boat: { w: 9, h: 6, end: 8 },
  small: { w: 2.4, h: 3, end: 0.8 },
};

const KIND: Record<Mode, Kind> = {
  rail: 'railcar',
  tram: 'tramcar',
  metro: 'tramcar',
  bus: 'bus',
  boat: 'boat',
  funicular: 'small',
  cablecar: 'small',
};

export const kindFor = (mode: Mode): Kind => KIND[mode] ?? 'bus';

/**
 * Deck's `getOrientation` yaw turns the model counter-clockwise seen from above (its +X goes to +Y,
 * so the +Y nose goes to -X); bearings run clockwise from north, hence the minus sign.
 * Confirmed on screen: a train with bearing 90 points east.
 */
export const yawFor = (bearing: number): number => -bearing;

type V3 = [number, number, number];
/** A cross-section: centred on X, from z0 to z1, at unit position y. */
type Section = { y: number; w: number; z0: number; z1: number };

class Builder {
  positions: number[] = [];
  normals: number[] = [];
  indices: number[] = [];

  /** A flat quad, wound so its normal faces away from `inside`. */
  private quad(a: V3, b: V3, c: V3, d: V3, inside: V3): void {
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const len = Math.hypot(n[0], n[1], n[2]) || 1;
    n = n.map((x) => x / len);
    const mid = [(a[0] + c[0]) / 2 - inside[0], (a[1] + c[1]) / 2 - inside[1], (a[2] + c[2]) / 2 - inside[2]];
    let q = [a, b, c, d];
    if (n[0] * mid[0] + n[1] * mid[1] + n[2] * mid[2] < 0) {
      q = [a, d, c, b];
      n = n.map((x) => -x);
    }
    const base = this.positions.length / 3;
    for (const p of q) {
      this.positions.push(p[0], p[1], p[2]);
      this.normals.push(n[0], n[1], n[2]);
    }
    this.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  /** A closed prism through rectangular sections: four side faces per step, an end cap at each end. */
  prism(sections: Section[]): this {
    const first = sections[0];
    const last = sections[sections.length - 1];
    const inside: V3 = [0, (first.y + last.y) / 2, (Math.min(...sections.map((s) => s.z0)) + Math.max(...sections.map((s) => s.z1))) / 2];
    const ring = (s: Section): V3[] => [
      [-s.w / 2, s.y, s.z0],
      [s.w / 2, s.y, s.z0],
      [s.w / 2, s.y, s.z1],
      [-s.w / 2, s.y, s.z1],
    ];
    for (let i = 0; i + 1 < sections.length; i++) {
      const a = ring(sections[i]);
      const b = ring(sections[i + 1]);
      for (let k = 0; k < 4; k++) this.quad(a[k], a[(k + 1) % 4], b[(k + 1) % 4], b[k], inside);
    }
    const [r0, r1] = [ring(first), ring(last)];
    this.quad(r0[0], r0[1], r0[2], r0[3], inside);
    this.quad(r1[0], r1[1], r1[2], r1[3], inside);
    return this;
  }

  build(): Mesh {
    return {
      positions: Float32Array.from(this.positions),
      normals: Float32Array.from(this.normals),
      indices: Uint16Array.from(this.indices),
    };
  }
}

/**
 * Body of a road or rail car: a box whose tapered ends (in plan, lowered at the roof) depend on the variant.
 * The nose is +Y: `head` is tapered at +Y only, `tail` at -Y only, `middle` at neither, `single` at both.
 */
function carSections(kind: Kind, length: number, variant: Variant): Section[] {
  const { w, h, end } = SIZE[kind];
  const e = Math.min(end / length, 0.3);
  const cap = (y: number): Section => ({ y, w: w * 0.72, z0: 0, z1: h * 0.9 });
  const full = (y: number): Section => ({ y, w, z0: 0, z1: h });
  const tailEnd = variant === 'tail' || variant === 'single';
  const headEnd = variant === 'head' || variant === 'single';
  return [
    ...(tailEnd ? [cap(-0.5), full(-0.5 + e)] : [full(-0.5)]),
    ...(headEnd ? [full(0.5 - e), cap(0.5)] : [full(0.5)]),
  ];
}

/** Flat-shaded low-poly body. `length` (metres) only sets how long the tapered ends are in the unit-length mesh. */
export function bodyMesh(kind: Kind, length: number, variant: Variant = 'single'): Mesh {
  const { w, h, end } = SIZE[kind];
  const b = new Builder();
  if (kind !== 'boat') return b.prism(carSections(kind, length, variant)).build();
  // hull with a pointed bow, then a deckhouse and a wheelhouse
  const hull = 2.4;
  const bow = Math.min(end / length, 0.3);
  const stern = Math.min(4 / length, 0.2);
  b.prism([
    { y: -0.5, w: w * 0.85, z0: 0, z1: hull },
    { y: -0.5 + stern, w, z0: 0, z1: hull },
    { y: 0.5 - bow, w, z0: 0, z1: hull },
    { y: 0.5, w: w * 0.1, z0: 0, z1: hull },
  ]);
  b.prism([
    { y: -0.3, w: w * 0.62, z0: hull, z1: 4.4 },
    { y: 0.2, w: w * 0.62, z0: hull, z1: 4.4 },
  ]);
  b.prism([
    { y: 0.0, w: w * 0.4, z0: 4.4, z1: h },
    { y: 0.16, w: w * 0.4, z0: 4.4, z1: h },
  ]);
  return b.build();
}

/** The window band, dark, standing 3 cm proud of the body so it never z-fights with it. */
export function glassMesh(kind: Kind, length: number, variant: Variant = 'single'): Mesh {
  const { w, h, end } = SIZE[kind];
  const o = 0.03;
  const b = new Builder();
  if (kind === 'boat') {
    b.prism([
      { y: -0.27, w: w * 0.62 + 2 * o, z0: 2.8, z1: 3.9 },
      { y: 0.17, w: w * 0.62 + 2 * o, z0: 2.8, z1: 3.9 },
    ]);
    b.prism([
      { y: 0.02, w: w * 0.4 + 2 * o, z0: 4.8, z1: 5.7 },
      { y: 0.14, w: w * 0.4 + 2 * o, z0: 4.8, z1: 5.7 },
    ]);
    return b.build();
  }
  const e = Math.min(end / length, 0.3);
  const flat = 0.005; // a flat end keeps the band just short of the joint
  const y0 = variant === 'tail' || variant === 'single' ? -0.5 + e : -0.5 + flat;
  const y1 = variant === 'head' || variant === 'single' ? 0.5 - e : 0.5 - flat;
  return b
    .prism([
      { y: y0, w: w + 2 * o, z0: h * 0.52, z1: h * 0.82 },
      { y: y1, w: w + 2 * o, z0: h * 0.52, z1: h * 0.82 },
    ])
    .build();
}

const MIN_WIDTH_PX = 4;
const MAP_LATITUDE = 46.4; // metres per pixel only needs the region's latitude

/** How much to widen (and heighten) a kind's body so it stays at least a few pixels wide when zoomed out; 1 once true scale is wide enough. Lengths are never exaggerated. */
export function bodyBoost(kind: Kind, zoom: number): number {
  const metresPerPixel = (78271.517 * Math.cos((MAP_LATITUDE * Math.PI) / 180)) / 2 ** zoom; // 512 px tiles
  return Math.max(1, (MIN_WIDTH_PX * metresPerPixel) / SIZE[kind].w);
}
