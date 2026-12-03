import type { Mode } from './live';

/** Metres: X across, Y along (tail -NOMINAL/2 .. nose +NOMINAL/2), Z up. The layer scales Y by length / NOMINAL. */
export type Mesh = { positions: Float32Array; normals: Float32Array; indices: Uint16Array };
/** A mesh with a per-vertex colour factor (RGB, 0..1) that deck multiplies by the instance colour. */
export type ColoredMesh = Mesh & { colors: Float32Array };
export type Kind = 'railcar' | 'tramcar' | 'bus' | 'boat' | 'small';

/** Length (metres) each kind's mesh is built at; the instance scale stretches Y to the real car (a factor near 1). */
export const NOMINAL: Record<Kind, number> = { railcar: 24, tramcar: 14, bus: 12, boat: 48, small: 12 };

/** Colour factor of the windows: the body colour darkened to this share (white bodies give a dark grey). */
export const GLASS_FACTOR = 0.15;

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
/** A cross-section: centred on X, from z0 to z1, at position y (metres). */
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
function carSections(kind: Kind, variant: Variant): Section[] {
  const { w, h, end } = SIZE[kind];
  const half = NOMINAL[kind] / 2;
  const e = Math.min(end, 0.3 * NOMINAL[kind]);
  const cap = (y: number): Section => ({ y, w: w * 0.72, z0: 0, z1: h * 0.9 });
  const full = (y: number): Section => ({ y, w, z0: 0, z1: h });
  const tailEnd = variant === 'tail' || variant === 'single';
  const headEnd = variant === 'head' || variant === 'single';
  return [
    ...(tailEnd ? [cap(-half), full(-half + e)] : [full(-half)]),
    ...(headEnd ? [full(half - e), cap(half)] : [full(half)]),
  ];
}

/** Flat-shaded low-poly body, built in metres at the kind's nominal length. */
export function bodyMesh(kind: Kind, variant: Variant = 'single'): Mesh {
  const { w, h, end } = SIZE[kind];
  const N = NOMINAL[kind];
  const b = new Builder();
  if (kind !== 'boat') return b.prism(carSections(kind, variant)).build();
  // hull with a pointed bow, then a deckhouse and a wheelhouse (fractions of the length, as metres)
  const y = (f: number) => f * N;
  const hull = 2.4;
  const bow = Math.min(end, 0.3 * N);
  const stern = Math.min(4, 0.2 * N);
  b.prism([
    { y: -N / 2, w: w * 0.85, z0: 0, z1: hull },
    { y: -N / 2 + stern, w, z0: 0, z1: hull },
    { y: N / 2 - bow, w, z0: 0, z1: hull },
    { y: N / 2, w: w * 0.1, z0: 0, z1: hull },
  ]);
  b.prism([
    { y: y(-0.3), w: w * 0.62, z0: hull, z1: 4.4 },
    { y: y(0.2), w: w * 0.62, z0: hull, z1: 4.4 },
  ]);
  b.prism([
    { y: y(0.0), w: w * 0.4, z0: 4.4, z1: h },
    { y: y(0.16), w: w * 0.4, z0: 4.4, z1: h },
  ]);
  return b.build();
}

/** The window band, standing 3 cm proud of the body so it never z-fights with it. */
export function glassMesh(kind: Kind, variant: Variant = 'single'): Mesh {
  const { w, h, end } = SIZE[kind];
  const N = NOMINAL[kind];
  const y = (f: number) => f * N;
  const o = 0.03;
  const b = new Builder();
  if (kind === 'boat') {
    b.prism([
      { y: y(-0.27), w: w * 0.62 + 2 * o, z0: 2.8, z1: 3.9 },
      { y: y(0.17), w: w * 0.62 + 2 * o, z0: 2.8, z1: 3.9 },
    ]);
    b.prism([
      { y: y(0.02), w: w * 0.4 + 2 * o, z0: 4.8, z1: 5.7 },
      { y: y(0.14), w: w * 0.4 + 2 * o, z0: 4.8, z1: 5.7 },
    ]);
    return b.build();
  }
  const e = Math.min(end, 0.3 * N);
  const flat = 0.005 * N; // a flat end keeps the band just short of the joint
  const y0 = variant === 'tail' || variant === 'single' ? -N / 2 + e : -N / 2 + flat;
  const y1 = variant === 'head' || variant === 'single' ? N / 2 - e : N / 2 - flat;
  return b
    .prism([
      { y: y0, w: w + 2 * o, z0: h * 0.52, z1: h * 0.82 },
      { y: y1, w: w + 2 * o, z0: h * 0.52, z1: h * 0.82 },
    ])
    .build();
}

/** Body and windows in one mesh: body vertices white (the instance colour shows as is), windows GLASS_FACTOR. */
export function carMesh(kind: Kind, variant: Variant = 'single'): ColoredMesh {
  const body = bodyMesh(kind, variant);
  const glass = glassMesh(kind, variant);
  const nb = body.positions.length / 3;
  const ng = glass.positions.length / 3;
  const positions = new Float32Array((nb + ng) * 3);
  positions.set(body.positions);
  positions.set(glass.positions, nb * 3);
  const normals = new Float32Array((nb + ng) * 3);
  normals.set(body.normals);
  normals.set(glass.normals, nb * 3);
  const colors = new Float32Array((nb + ng) * 3);
  colors.fill(1, 0, nb * 3);
  colors.fill(GLASS_FACTOR, nb * 3);
  const indices = new Uint16Array(body.indices.length + glass.indices.length);
  indices.set(body.indices);
  for (let i = 0; i < glass.indices.length; i++) indices[body.indices.length + i] = glass.indices[i] + nb;
  return { positions, normals, colors, indices };
}

/** A body is drawn at least this many pixels wide (legibility over strict scale where the 3D level begins). */
export const MIN_WIDTH_PX = 6;
const MAP_LATITUDE = 46.4; // metres per pixel only needs the region's latitude
/** At most this many times the real width: enough for the narrowest kind (tram, 2.4 m) to be 6 px wide from zoom 15.85, the
 *  bottom of the models band (needs 2.28). */
export const MAX_WIDTH_BOOST = 2.4;
/** The height follows the widening by this share of it. */
export const HEIGHT_FOLLOWS = 0.6;

/** How much to widen a kind's body so it is never under `MIN_WIDTH_PX` wide on screen: 1 at true scale, never over 2.4, which holds the 6 px
 *  across the whole models band for every kind. Lengths are never exaggerated. Uses a fixed latitude (46.4); picking and the
 *  band's rim use the map centre's, a difference of well under 1 %. */
export function widthBoost(kind: Kind, zoom: number): number {
  const metresPerPixel = (78271.517 * Math.cos((MAP_LATITUDE * Math.PI) / 180)) / 2 ** zoom; // 512 px tiles
  return Math.min(MAX_WIDTH_BOOST, Math.max(1, (MIN_WIDTH_PX * metresPerPixel) / SIZE[kind].w));
}

/** How much to heighten a body alongside `widthBoost`: 1 + 60 % of the widening. */
export function heightBoost(kind: Kind, zoom: number): number {
  return 1 + (widthBoost(kind, zoom) - 1) * HEIGHT_FOLLOWS;
}

/** The real width in metres of a kind's body. */
export const widthOf = (kind: Kind): number => SIZE[kind].w;

/** The real height in metres of a kind's body. */
export const heightOf = (kind: Kind): number => SIZE[kind].h;
