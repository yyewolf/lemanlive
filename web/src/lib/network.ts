import type { Box, TracksResponse } from './api';
import { offset } from './geo';
import { underOpacity } from './rail';
import {
  BALLAST_DROP,
  BALLAST_RGB,
  BALLAST_W,
  CONCRETE_RGB,
  METRE_GAUGE,
  RAIL_FOOT_W,
  RAIL_H,
  RAIL_HEAD_W,
  RAIL_RGB,
  SHOULDER_DROP,
  SHOULDER_RGB,
  SHOULDER_W,
  SLEEPER_H,
  SLEEPER_SPACING,
  STANDARD_GAUGE,
  TIMBER_RGB,
  PathBuffers,
  type SleeperBuffers,
  type SleeperWindow,
} from './track';

// The track network around the view, from the server's track graph (/api/tracks): every track, whether a train is on
// it or not. Its height is the rail's (see Rail), but for the network as a whole: the ground under each track, smoothed
// along the tracks, through junctions too, so one stretch of track has one height whatever trip runs over it, and a
// train on it stands on what is drawn. Tunnels and bridges hold no ground: their track runs smooth from portal to
// portal, from abutment to abutment.
//
// The smoothing is a screened Poisson problem over the tracks: the height z minimises
//   sum over track segments (z_a - z_b)^2 / length  +  sum over samples (h / L^2) (z - ground)^2
// (h the track length a sample stands for, L how far the ground is smoothed), solved by conjugate gradients, twice in a
// row for a smoother profile. A steady slope is kept exactly; a bump shorter than L is flattened away.
//
// The work is split so that a worker can do the heavy part (see track-work.ts): `buildParts`, `solveHeights` and
// `drawNetwork` are plain functions of typed arrays; `Network` is what the main thread keeps to place the cars on the
// track (`zAt`) and lay the sleepers near the centre of the view.

/** Kinds of track (bits, as /api/tracks gives them). */
export const K_RAIL = 1;
export const K_NARROW = 2;
export const K_LIGHT = 4;
export const K_TRAM = 8;
export const K_SUBWAY = 16;
export const K_FUNICULAR = 32;

const STRUCT_NONE = 0;

/** Metres between height samples along a track, at most. */
export const SAMPLE_M = 20;
const M_PER_DEG = 111_195.08;

/** How far (metres) the ground under a kind of track is smoothed: a main line most, a tram line least. */
export function smoothingOf(kind: number): number {
  if (kind & K_RAIL) return 220;
  if (kind & (K_SUBWAY | K_NARROW)) return 150;
  if (kind & K_LIGHT) return 120;
  if (kind & K_TRAM) return 50;
  return 30; // funicular
}

/** Metres between the rails of a kind of track: standard gauge for main lines, metros and light rail, else metre gauge. */
export function gaugeOf(kind: number): number {
  return kind & (K_RAIL | K_SUBWAY | K_LIGHT) ? STANDARD_GAUGE : METRE_GAUGE;
}

/** Whether a kind of track is widened like a main-line car (else like a tram's): see widthBoost. */
export const wideKind = (kind: number): boolean => (kind & (K_RAIL | K_SUBWAY | K_LIGHT)) !== 0;

/** Metres over which the track fades out towards the edge of the network's box. */
export const EDGE_FADE_M = 500;
/**
 * A track is within this many metres of a point for `zAt` to answer there: more than a vehicle's path strays from the
 * track it stands for (the server simplifies paths, a chord across a curve is metres off), less than the tracks of a
 * parallel line usually are; and, given a heading, it must run within 30° of it.
 */
const ON_TRACK_M = 6;
const ON_TRACK_COS = Math.cos((30 * Math.PI) / 180);
const CELL_DEG = 0.0005;

/**
 * The network as typed arrays. Samples: the graph's nodes first, then the points between them. Chains: runs of track
 * of one kind and structure between junctions (or ends), each the samples `chainS[chainOff[c]..chainOff[c+1])` at
 * `chainDist` metres along it.
 */
export type NetParts = {
  box: Box;
  lon: Float64Array;
  lat: Float64Array;
  /** h / L^2 per sample; 0 in tunnels and on bridges */
  weight: Float64Array;
  adjOff: Uint32Array;
  adjTo: Uint32Array;
  adjW: Float64Array;
  segA: Uint32Array;
  segB: Uint32Array;
  chainOff: Uint32Array;
  chainS: Uint32Array;
  chainDist: Float64Array;
  chainKind: Uint8Array;
  chainStruct: Uint8Array;
};

/** Builds the network's arrays from an /api/tracks answer for `box`. */
export function buildParts(box: Box, data: TracksResponse): NetParts {
  const cosLat = cosOf(box);
  const nodes = data.nodes.length / 2;
  const edges = data.edges.length / 4;
  const deg = new Uint32Array(nodes + 1);
  for (let e = 0; e < edges; e++) {
    deg[data.edges[e * 4]]++;
    deg[data.edges[e * 4 + 1]]++;
  }
  const incOff = new Uint32Array(nodes + 1);
  for (let n = 0; n < nodes; n++) incOff[n + 1] = incOff[n] + deg[n];
  const inc = new Uint32Array(incOff[nodes]);
  const fill = incOff.slice(0, nodes);
  for (let e = 0; e < edges; e++) {
    inc[fill[data.edges[e * 4]]++] = e;
    inc[fill[data.edges[e * 4 + 1]]++] = e;
  }
  const kindOf = (e: number) => data.edges[e * 4 + 2];
  const structOf = (e: number) => data.edges[e * 4 + 3];
  const other = (e: number, n: number) => (data.edges[e * 4] === n ? data.edges[e * 4 + 1] : data.edges[e * 4]);
  // a node a chain runs through: two edges, alike
  const through = (n: number) => {
    if (incOff[n + 1] - incOff[n] !== 2) return false;
    const a = inc[incOff[n]];
    const b = inc[incOff[n] + 1];
    return kindOf(a) === kindOf(b) && structOf(a) === structOf(b);
  };
  const used = new Uint8Array(edges);
  const runs: { nodes: number[]; kind: number; struct: number }[] = [];
  const walk = (start: number, e0: number) => {
    const seq = [start];
    let n = start;
    let e = e0;
    for (;;) {
      used[e] = 1;
      n = other(e, n);
      seq.push(n);
      if (n === start || !through(n)) break;
      const a = inc[incOff[n]];
      const next = a === e ? inc[incOff[n] + 1] : a;
      if (used[next]) break;
      e = next;
    }
    runs.push({ nodes: seq, kind: kindOf(e0), struct: structOf(e0) });
  };
  for (let n = 0; n < nodes; n++) {
    if (through(n)) continue;
    for (let i = incOff[n]; i < incOff[n + 1]; i++) if (!used[inc[i]]) walk(n, inc[i]);
  }
  for (let e = 0; e < edges; e++) if (!used[e]) walk(data.edges[e * 4], e); // loops

  const metres = (a: number, b: number) =>
    Math.hypot((data.nodes[b * 2] - data.nodes[a * 2]) * cosLat, data.nodes[b * 2 + 1] - data.nodes[a * 2 + 1]) * M_PER_DEG;
  let extra = 0;
  let chainLen = 0;
  for (const r of runs) {
    for (let i = 1; i < r.nodes.length; i++) {
      const m = Math.max(1, Math.ceil(metres(r.nodes[i - 1], r.nodes[i]) / SAMPLE_M));
      extra += m - 1;
      chainLen += m;
    }
    chainLen++;
  }
  const count = nodes + extra;
  const lon = new Float64Array(count);
  const lat = new Float64Array(count);
  for (let n = 0; n < nodes; n++) {
    lon[n] = data.nodes[n * 2];
    lat[n] = data.nodes[n * 2 + 1];
  }
  const h = new Float64Array(count);
  const longest = new Float64Array(count);
  const onGround = new Uint8Array(count);
  const nseg = chainLen - runs.length;
  const segA = new Uint32Array(nseg);
  const segB = new Uint32Array(nseg);
  const segLen = new Float64Array(nseg);
  const chainOff = new Uint32Array(runs.length + 1);
  const chainS = new Uint32Array(chainLen);
  const chainDist = new Float64Array(chainLen);
  const chainKind = new Uint8Array(runs.length);
  const chainStruct = new Uint8Array(runs.length);
  let next = nodes;
  let k = 0; // into chainS
  let sg = 0; // segments
  runs.forEach((r, c) => {
    chainOff[c] = k;
    chainKind[c] = r.kind;
    chainStruct[c] = r.struct;
    const L = smoothingOf(r.kind);
    const put = (s: number, d: number) => {
      chainS[k] = s;
      chainDist[k] = d;
      longest[s] = Math.max(longest[s], L);
      if (r.struct === STRUCT_NONE) onGround[s] = 1;
      if (k > chainOff[c]) {
        const a = chainS[k - 1];
        const len = d - chainDist[k - 1];
        h[a] += len / 2;
        h[s] += len / 2;
        segA[sg] = a;
        segB[sg] = s;
        segLen[sg++] = len;
      }
      k++;
    };
    put(r.nodes[0], 0);
    for (let i = 1; i < r.nodes.length; i++) {
      const a = r.nodes[i - 1];
      const b = r.nodes[i];
      const len = metres(a, b);
      const m = Math.max(1, Math.ceil(len / SAMPLE_M));
      const d0 = chainDist[k - 1];
      for (let j = 1; j < m; j++) {
        const t = j / m;
        lon[next] = lon[a] + (lon[b] - lon[a]) * t;
        lat[next] = lat[a] + (lat[b] - lat[a]) * t;
        put(next++, d0 + len * t);
      }
      put(b, d0 + len);
    }
  });
  chainOff[runs.length] = k;
  const weight = new Float64Array(count);
  for (let i = 0; i < count; i++) weight[i] = onGround[i] ? h[i] / (longest[i] * longest[i]) : 0;
  const adjDeg = new Uint32Array(count);
  for (let s = 0; s < nseg; s++) {
    adjDeg[segA[s]]++;
    adjDeg[segB[s]]++;
  }
  const adjOff = new Uint32Array(count + 1);
  for (let i = 0; i < count; i++) adjOff[i + 1] = adjOff[i] + adjDeg[i];
  const adjTo = new Uint32Array(adjOff[count]);
  const adjW = new Float64Array(adjOff[count]);
  const at = adjOff.slice(0, count);
  for (let s = 0; s < nseg; s++) {
    const a = segA[s];
    const b = segB[s];
    const w = 1 / Math.max(segLen[s], 0.5);
    adjTo[at[a]] = b;
    adjW[at[a]++] = w;
    adjTo[at[b]] = a;
    adjW[at[b]++] = w;
  }
  return { box, lon, lat, weight, adjOff, adjTo, adjW, segA, segB, chainOff, chainS, chainDist, chainKind, chainStruct };
}

/**
 * The heights of the samples for the ground under them (`ground`, per sample). A ground of 0 or less is taken as not
 * known yet (elevation tiles still loading: the lake's region is far above the sea): the track there follows its
 * neighbours. `start` is where the solver starts from (the last heights, or the ground).
 */
export function solveHeights(p: NetParts, ground: Float64Array, start?: Float64Array): Float64Array {
  const n = p.lon.length;
  // two passes at 0.7 L: a smoother profile than one at L, for the same reach; a track with no ground known anywhere
  // along it still needs a height, hence the faint pull towards 0
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = ((ground[i] > 0 ? p.weight[i] : 0) + 1e-9) / 0.49;
  const b = new Float64Array(n);
  for (let i = 0; i < n; i++) b[i] = w[i] * ground[i];
  const once = cg(p.adjOff, p.adjTo, p.adjW, w, b, start && start.length === n ? start : ground);
  for (let i = 0; i < n; i++) b[i] = w[i] * once[i];
  return cg(p.adjOff, p.adjTo, p.adjW, w, b, once);
}

/**
 * Solves (diag(w) + Laplacian) x = b by conjugate gradients with a Jacobi preconditioner, from `x0`, until no sample's
 * residual is worth more than a centimetre (or 500 iterations).
 */
function cg(off: Uint32Array, to: Uint32Array, wt: Float64Array, w: Float64Array, b: Float64Array, x0: Float64Array): Float64Array {
  const n = w.length;
  const diag = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = w[i];
    for (let k = off[i]; k < off[i + 1]; k++) s += wt[k];
    diag[i] = s;
  }
  const mul = (x: Float64Array, out: Float64Array) => {
    for (let i = 0; i < n; i++) {
      let s = diag[i] * x[i];
      for (let k = off[i]; k < off[i + 1]; k++) s -= wt[k] * x[to[k]];
      out[i] = s;
    }
  };
  const x = Float64Array.from(x0);
  const r = new Float64Array(n);
  const z = new Float64Array(n);
  const p = new Float64Array(n);
  const q = new Float64Array(n);
  mul(x, q);
  for (let i = 0; i < n; i++) {
    r[i] = b[i] - q[i];
    z[i] = r[i] / diag[i];
    p[i] = z[i];
  }
  let rz = 0;
  for (let i = 0; i < n; i++) rz += r[i] * z[i];
  for (let it = 0; it < 500; it++) {
    let worst = 0;
    for (let i = 0; i < n; i++) worst = Math.max(worst, Math.abs(r[i] / diag[i]));
    if (worst < 0.01) break;
    mul(p, q);
    let pq = 0;
    for (let i = 0; i < n; i++) pq += p[i] * q[i];
    if (!(pq > 0)) break;
    const alpha = rz / pq;
    for (let i = 0; i < n; i++) {
      x[i] += alpha * p[i];
      r[i] -= alpha * q[i];
      z[i] = r[i] / diag[i];
    }
    let rz2 = 0;
    for (let i = 0; i < n; i++) rz2 += r[i] * z[i];
    const beta = rz2 / rz;
    rz = rz2;
    for (let i = 0; i < n; i++) p[i] = z[i] + beta * p[i];
  }
  return x;
}

function cosOf(box: Box): number {
  return Math.cos((((box.minLat + box.maxLat) / 2) * Math.PI) / 180);
}

/** How opaque the track is at a sample: faint under the ground, fading out towards the edge of the box. */
function opacityAt(box: Box, cosLat: number, lon: number, lat: number, ground: number, z: number): number {
  const under = ground > 0 ? underOpacity(ground - z) : 1;
  const edge = Math.min((lon - box.minLon) * cosLat, (box.maxLon - lon) * cosLat, lat - box.minLat, box.maxLat - lat) * M_PER_DEG;
  const e = Math.min(1, Math.max(0, edge / EDGE_FADE_M));
  return under * e * e * (3 - 2 * e);
}

/** What the track is drawn with: shoulders, ballast and rails (binary PathLayer data each). */
export type NetDraw = { shoulder: PathBuffers; ballast: PathBuffers; rails: PathBuffers };

/**
 * Shoulders, ballast and rails of every track. `widenRail` and `widenTram` widen it as the cars of those kinds are
 * (see widthBoost); `light` dims the colours (see Track.setLight).
 */
export function drawNetwork(p: NetParts, z: Float64Array, ground: Float64Array, widenRail: number, widenTram: number, light: number): NetDraw {
  const cosLat = cosOf(p.box);
  const shoulder = new PathBuffers();
  const ballast = new PathBuffers();
  const rails = new PathBuffers();
  shoulder.light = ballast.light = rails.light = light;
  const side = new Float64Array(2);
  const chains = p.chainKind.length;
  for (let c = 0; c < chains; c++) {
    const lo = p.chainOff[c];
    const n = p.chainOff[c + 1] - lo;
    const kind = p.chainKind[c];
    const widen = wideKind(kind) ? widenRail : widenTram;
    const gauge = gaugeOf(kind);
    const across = (gauge / STANDARD_GAUGE) * widen;
    const half = ((gauge + RAIL_HEAD_W) / 2) * widen;
    const alpha = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const s = p.chainS[lo + i];
      alpha[i] = Math.round(255 * opacityAt(p.box, cosLat, p.lon[s], p.lat[s], ground[s], z[s]));
    }
    shoulder.begin(n);
    ballast.begin(n);
    for (let i = 0; i < n; i++) {
      const s = p.chainS[lo + i];
      shoulder.push(p.lon[s], p.lat[s], z[s] - SHOULDER_DROP, SHOULDER_RGB, alpha[i], SHOULDER_W * across);
      ballast.push(p.lon[s], p.lat[s], z[s] - BALLAST_DROP, BALLAST_RGB, alpha[i], BALLAST_W * across);
    }
    shoulder.end();
    ballast.end();
    for (const sign of [-1, 1]) {
      rails.begin(n);
      for (let i = 0; i < n; i++) {
        const s = p.chainS[lo + i];
        // the bearing of the chord through its neighbours
        const a = p.chainS[lo + Math.max(0, i - 1)];
        const b = p.chainS[lo + Math.min(n - 1, i + 1)];
        const bearing = ((Math.atan2((p.lon[b] - p.lon[a]) * cosLat, p.lat[b] - p.lat[a]) * 180) / Math.PI + 360) % 360;
        offset(p.lon[s], p.lat[s], bearing, 0, sign * half, side, 0);
        rails.push(side[0], side[1], z[s], RAIL_RGB, alpha[i], RAIL_FOOT_W * widen);
      }
      rails.end();
    }
  }
  return { shoulder, ballast, rails };
}

/** What the main thread keeps of the network to set the cars on it and lay the sleepers (see track-work.ts). */
export type NetIndex = Pick<NetParts, 'box' | 'lon' | 'lat' | 'segA' | 'segB' | 'chainOff' | 'chainS' | 'chainDist' | 'chainKind'>;

export class Network {
  readonly box: Box;
  /** Heights and ground per sample: empty until the first solve has come back. */
  z: Float64Array = new Float64Array(0);
  ground: Float64Array = new Float64Array(0);
  /** Rises whenever the heights change. */
  version = 0;
  private grid = new Map<number, number[]>();
  private cosLat: number;

  constructor(readonly p: NetIndex) {
    this.box = p.box;
    this.cosLat = cosOf(p.box);
    const { lon, lat, segA, segB } = p;
    for (let k = 0; k < segA.length; k++) {
      const a = segA[k];
      const b = segB[k];
      const x0 = Math.floor(Math.min(lon[a], lon[b]) / CELL_DEG);
      const x1 = Math.floor(Math.max(lon[a], lon[b]) / CELL_DEG);
      const y0 = Math.floor(Math.min(lat[a], lat[b]) / CELL_DEG);
      const y1 = Math.floor(Math.max(lat[a], lat[b]) / CELL_DEG);
      for (let x = x0; x <= x1; x++)
        for (let y = y0; y <= y1; y++) {
          const key = x * 1_000_003 + y;
          const list = this.grid.get(key);
          if (list) list.push(k);
          else this.grid.set(key, [k]);
        }
    }
  }

  /** Samples, for the ground under them to be read. */
  get count(): number {
    return this.p.lon.length;
  }

  /** New heights (and the ground they were solved on). */
  setHeights(z: Float64Array, ground: Float64Array): void {
    this.z = z;
    this.ground = ground;
    this.version++;
  }

  /** Whether (lon, lat) is at least `margin` metres inside the box. */
  covers(lon: number, lat: number, margin: number): boolean {
    const dLat = margin / M_PER_DEG;
    const dLon = dLat / this.cosLat;
    return lon - dLon > this.box.minLon && lon + dLon < this.box.maxLon && lat - dLat > this.box.minLat && lat + dLat < this.box.maxLat;
  }

  /**
   * Height of the track at (lon, lat), if a track of the network passes within ON_TRACK_M (running the way of
   * `bearing`, degrees, either direction, when given); else NaN.
   */
  zAt(lon: number, lat: number, bearing?: number): number {
    if (this.version === 0) return NaN;
    const { lon: L, lat: B, segA, segB } = this.p;
    const x = Math.floor(lon / CELL_DEG);
    const y = Math.floor(lat / CELL_DEG);
    const kx = this.cosLat * M_PER_DEG;
    let best = ON_TRACK_M;
    let z = NaN;
    const hx = bearing === undefined ? 0 : Math.sin((bearing * Math.PI) / 180);
    const hy = bearing === undefined ? 0 : Math.cos((bearing * Math.PI) / 180);
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++) {
        const list = this.grid.get((x + dx) * 1_000_003 + (y + dy));
        if (!list) continue;
        for (const k of list) {
          const a = segA[k];
          const b = segB[k];
          const bx = (L[b] - L[a]) * kx;
          const by = (B[b] - B[a]) * M_PER_DEG;
          const px = (lon - L[a]) * kx;
          const py = (lat - B[a]) * M_PER_DEG;
          const l2 = bx * bx + by * by;
          // a crossing track, a bridge over this one: not the track the vehicle runs on
          if (bearing !== undefined && l2 > 0 && Math.abs(bx * hx + by * hy) < ON_TRACK_COS * Math.sqrt(l2)) continue;
          const t = l2 > 0 ? Math.min(1, Math.max(0, (px * bx + py * by) / l2)) : 0;
          const d = Math.hypot(px - t * bx, py - t * by);
          if (d < best) {
            best = d;
            z = this.z[a] + (this.z[b] - this.z[a]) * t;
          }
        }
      }
    return z;
  }

  /** The sleepers within the window into `out` (cleared first): every SLEEPER_SPACING metres from each chain's start. */
  sleepers(out: SleeperBuffers, w: NonNullable<SleeperWindow>, widenRail: number, widenTram: number): void {
    out.clear();
    if (this.version === 0) return;
    const { lon: L, lat: B, chainOff, chainS, chainDist, chainKind } = this.p;
    const r = w.radius / M_PER_DEG;
    const cos = this.cosLat;
    const pad = SAMPLE_M / M_PER_DEG;
    const near = (s: number) => {
      const dx = (L[s] - w.lon) * cos;
      const dy = B[s] - w.lat;
      return dx * dx + dy * dy <= (r + pad) * (r + pad);
    };
    const opacity = (s: number) => opacityAt(this.box, cos, L[s], B[s], this.ground[s], this.z[s]);
    for (let c = 0; c < chainKind.length; c++) {
      const kind = chainKind[c];
      const across = (gaugeOf(kind) / STANDARD_GAUGE) * (wideKind(kind) ? widenRail : widenTram);
      const rgb = kind & (K_TRAM | K_FUNICULAR) && !wideKind(kind) ? TIMBER_RGB : CONCRETE_RGB;
      for (let i = chainOff[c] + 1; i < chainOff[c + 1]; i++) {
        const a = chainS[i - 1];
        const b = chainS[i];
        if (!near(a) && !near(b)) continue;
        const d0 = chainDist[i - 1];
        const d1 = chainDist[i];
        const len = d1 - d0;
        if (!(len > 0)) continue;
        const bearing = ((Math.atan2((L[b] - L[a]) * cos, B[b] - B[a]) * 180) / Math.PI + 360) % 360;
        const grade = (Math.atan2(this.z[b] - this.z[a], len) * 180) / Math.PI;
        const oa = opacity(a);
        const ob = opacity(b);
        for (let k = Math.ceil(d0 / SLEEPER_SPACING); k * SLEEPER_SPACING < d1; k++) {
          const t = (k * SLEEPER_SPACING - d0) / len;
          const lon = L[a] + (L[b] - L[a]) * t;
          const lat = B[a] + (B[b] - B[a]) * t;
          const dx = (lon - w.lon) * cos;
          const dy = lat - w.lat;
          if (dx * dx + dy * dy > r * r) continue;
          const alpha = Math.round(255 * (oa + (ob - oa) * t));
          if (alpha === 0) continue;
          const z = this.z[a] + (this.z[b] - this.z[a]) * t;
          // each one weathered a little differently, the same every frame
          const shade = 0.92 + 0.12 * ((((Math.sin((k + 31 * chainS[chainOff[c]]) * 12.9898) * 43758.5453) % 1) + 1) % 1);
          out.push(lon, lat, z - RAIL_H - SLEEPER_H, bearing, grade, across, rgb, shade, alpha);
        }
      }
    }
  }
}

/** Metres from the view's centre to each edge of the box fetched, and how close to an edge the centre may come. */
export const NETWORK_RADIUS_M = 3000;
export const NETWORK_KEEP_M = 1500;

/** The box of the network to fetch around (lon, lat). */
export function networkBox(lon: number, lat: number): Box {
  const dLat = NETWORK_RADIUS_M / M_PER_DEG;
  const dLon = dLat / Math.cos((lat * Math.PI) / 180);
  const r = (v: number) => Math.round(v * 1e4) / 1e4; // a stable URL for the same place
  return { minLon: r(lon - dLon), minLat: r(lat - dLat), maxLon: r(lon + dLon), maxLat: r(lat + dLat) };
}
