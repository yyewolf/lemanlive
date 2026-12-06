import { PathLayer } from '@deck.gl/layers';
import { SimpleMeshLayer } from '@deck.gl/mesh-layers';
import type { Box, TrackTileResponse, TracksResponse } from './api';
import { Network, networkBox, NETWORK_KEEP_M, EDGE_FADE_M } from './network';
import { sleeperMesh, SleeperBuffers, type SleeperWindow, type Track } from './track';
import { CONCRETE, TRACK_MATERIALS, type TrackMaterialKind } from './track-material';
import { Work, type DrawData, type PathData, type TileGeom, type WorkIn, type WorkOut } from './track-work';

// The track at every zoom, run from the main thread:
//  - near the view (from NETWORK_ZOOM), the network as it is built (see Network): rails, sleepers, ballast, on heights
//    smoothed along the tracks, which the cars stand on;
//  - everywhere in view, at any zoom, every track as a line on the ground, from the server's track tiles.
// The heavy work, building the network, solving its heights, filling the buffers, decoding the tiles, is done by a
// worker (track-work.ts). What stays here is what needs the map: reading the ground under the points, a few
// milliseconds of it per frame (GroundQueue), and the deck layers.

/** The network is fetched from this zoom, and let go below the second (the distant lines then cover its box too). */
export const NETWORK_ZOOM = 15.5;
const NETWORK_DROP_ZOOM = 14;
/** The network's heights are solved again at most this often while the ground changes (elevation tiles arriving). */
const SOLVE_MS = 400;
/** Milliseconds of ground reading per frame. */
const GROUND_BUDGET_MS = 3;
/** Track tiles: their zoom range, how many cover the view at most, how many are kept, fetched at once. */
const MIN_TILE_ZOOM = 5;
const MAX_TILE_ZOOM = 14;
const MAX_VIEW_TILES = 48;
const KEEP_TILES = 300;
const TILE_FETCHES = 6;
/** Distant lines are at least this many pixels wide. */
const FAR_MIN_PX = 1;

type Ground = (lon: number, lat: number) => number;

/** What the scene needs of the view each frame. */
export type TrackView = {
  zoom: number;
  lon: number;
  lat: number;
  bounds: Box;
  /** metres per pixel at the centre */
  mpp: number;
  relief: boolean;
  epoch: number;
  light: number;
  widenRail: number;
  widenTram: number;
  /** where sleepers are laid, or null */
  sleepers: SleeperWindow;
};

/** The worker, or the same work done in place where there are no workers (tests). */
export interface Builder {
  post(m: WorkIn, transfer?: Transferable[]): void;
  onmessage: ((m: WorkOut) => void) | null;
}

export function createBuilder(): Builder {
  if (typeof Worker !== 'undefined') {
    try {
      const w = new Worker(new URL('./track-worker.ts', import.meta.url), { type: 'module' });
      const b: Builder = {
        post: (m, t) => w.postMessage(m, t ?? []),
        onmessage: null,
      };
      w.onmessage = (e: MessageEvent<WorkOut>) => b.onmessage?.(e.data);
      return b;
    } catch {
      // no module workers: in place
    }
  }
  return inlineBuilder();
}

/** The work done on this thread, a task later (as a worker would answer). */
export function inlineBuilder(): Builder {
  const work = new Work();
  const b: Builder = {
    post: (m) => {
      setTimeout(() => {
        const r = work.handle(m);
        if (r) b.onmessage?.(r[0]);
      }, 0);
    },
    onmessage: null,
  };
  return b;
}

type Job = { key: string; lon: Float64Array; lat: Float64Array; out: Float64Array; i: number; epoch: number; done: (out: Float64Array, epoch: number) => void };

/** Reads the ground under many points, a little each frame. A job added under a key replaces the one waiting there. */
export class GroundQueue {
  private jobs: Job[] = [];

  add(key: string, lon: Float64Array, lat: Float64Array, epoch: number, done: (out: Float64Array, epoch: number) => void): void {
    this.jobs = this.jobs.filter((j) => j.key !== key);
    this.jobs.push({ key, lon, lat, out: new Float64Array(lon.length), i: 0, epoch, done });
  }

  has(key: string): boolean {
    return this.jobs.some((j) => j.key === key);
  }

  /** Works through the jobs, first come first, for about `budgetMs`. */
  run(ground: Ground, budgetMs: number): void {
    const until = performance.now() + budgetMs;
    while (this.jobs.length) {
      const j = this.jobs[0];
      const n = j.lon.length;
      while (j.i < n) {
        const end = Math.min(n, j.i + 256);
        for (; j.i < end; j.i++) j.out[j.i] = ground(j.lon[j.i], j.lat[j.i]);
        if (performance.now() >= until) return;
      }
      this.jobs.shift();
      j.done(j.out, j.epoch);
      if (performance.now() >= until) return;
    }
  }
}

/** The zoom of the track tiles for a map zoom. */
export const tileZoomFor = (zoom: number): number => Math.max(MIN_TILE_ZOOM, Math.min(MAX_TILE_ZOOM, Math.round(zoom) - 1));

/** The tiles covering a box, at the tile zoom for `zoom` or coarser, so that there are at most MAX_VIEW_TILES. */
export function tilesFor(b: Box, zoom: number): { z: number; x: number; y: number }[] {
  const tx = (lon: number, z: number) => Math.floor(((lon + 180) / 360) * 2 ** z);
  const ty = (lat: number, z: number) => {
    const r = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
    return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
  };
  for (let z = tileZoomFor(zoom); z >= MIN_TILE_ZOOM; z--) {
    const n = 2 ** z;
    const x0 = Math.max(0, tx(b.minLon, z));
    const x1 = Math.min(n - 1, tx(b.maxLon, z));
    const y0 = Math.max(0, ty(b.maxLat, z));
    const y1 = Math.min(n - 1, ty(b.minLat, z));
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > MAX_VIEW_TILES && z > MIN_TILE_ZOOM) continue;
    const out: { z: number; x: number; y: number }[] = [];
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push({ z, x, y });
    return out;
  }
  return [];
}

type TileState = { geom: TileGeom | null; ground: Float64Array | null; groundEpoch: number; failed: boolean };

export type Deps = {
  fetchTracks: (box: Box, signal: AbortSignal) => Promise<TracksResponse | null>;
  fetchTile: (z: number, x: number, y: number, signal: AbortSignal) => Promise<TrackTileResponse | null>;
  builder?: Builder;
};

type SleeperAccessors = {
  orientation: (_: unknown, o: { index: number }) => [number, number, number];
  scale: (_: unknown, o: { index: number }) => [number, number, number];
};
/** Accessors reading one SleeperBuffers (deck's SimpleMeshLayer takes orientation and scale only through accessors). */
export function sleeperAccessors(b: SleeperBuffers): SleeperAccessors {
  const o = [0, 0, 0] as [number, number, number];
  const sc = [1, 1, 1] as [number, number, number];
  return {
    orientation: (_, { index }) => {
      o[0] = b.orientations[index * 3];
      o[1] = b.orientations[index * 3 + 1];
      o[2] = b.orientations[index * 3 + 2];
      return o;
    },
    scale: (_, { index }) => {
      sc[0] = b.scales[index * 3];
      sc[1] = b.scales[index * 3 + 1];
      sc[2] = b.scales[index * 3 + 2];
      return sc;
    },
  };
}
const SLEEPER_MESH = (() => {
  const m = sleeperMesh();
  return { attributes: { positions: { value: m.positions, size: 3 }, normals: { value: m.normals, size: 3 } }, indices: { value: m.indices, size: 1 } };
})();

export class TrackScene {
  /** Rises whenever something drawn has changed. */
  version = 0;
  /** The network the cars stand on: there, with heights, and around the view; else null. */
  network: Network | null = null;
  private builder: Builder;
  private queue = new GroundQueue();
  // the network
  private net: Network | null = null;
  private netId = 0; // the network asked for last
  private netOf = 0; // the one in `net`
  private next: { id: number; net: Network } | null = null; // built, waiting for its heights
  private netBox: Box | null = null;
  private netPending: AbortController | null = null;
  private netOff = false;
  private netRetryAt = 0;
  private solving = false;
  private solvedEpoch = NaN;
  private solvedAt = -Infinity;
  private seq = 0;
  private drawSeq = 0; // the latest draw asked for
  private drawKey = '';
  private netDraw: DrawData | null = null;
  private netDrawVersion = 0;
  private sleepers = new SleeperBuffers();
  private sleeperKey = '';
  private sleeperVersion = 0;
  private sleeperAcc = sleeperAccessors(this.sleepers);
  // the tiles
  private tiles = new Map<string, TileState>();
  private inView: string[] = [];
  private fetching = 0;
  private tilesOff = false;
  private farSeq = 0;
  private farBusy = false;
  private farDirty = false;
  private farKey = '';
  private far: PathData | null = null;
  private farVersion = 0;
  private flat = false;

  constructor(private deps: Deps) {
    this.builder = deps.builder ?? createBuilder();
    this.builder.onmessage = (m) => this.receive(m);
  }

  /** Each frame: what to fetch, what ground to read, what to ask the worker for. */
  frame(v: TrackView, ground: Ground): void {
    this.flat = !v.relief;
    this.keepNetwork(v);
    this.keepTiles(v);
    this.queue.run(ground, GROUND_BUDGET_MS);
    this.keepSleepers(v);
    const net = this.net;
    this.network = net && net.version > 0 && net.covers(v.lon, v.lat, 0) ? net : null;
  }

  private keepNetwork(v: TrackView): void {
    // on a flat map the cars run on the map's own lines: the distant lines are the track there
    if ((v.zoom < NETWORK_DROP_ZOOM || !v.relief) && (this.net || this.netBox)) this.dropNetwork();
    if (
      v.relief &&
      v.zoom >= NETWORK_ZOOM &&
      !this.netOff &&
      !this.netPending &&
      performance.now() >= this.netRetryAt &&
      !(this.netBox && boxCovers(this.netBox, v.lon, v.lat, NETWORK_KEEP_M))
    ) {
      const box = networkBox(v.lon, v.lat);
      const ctl = (this.netPending = new AbortController());
      this.deps
        .fetchTracks(box, ctl.signal)
        .then((data) => {
          if (data === null) {
            this.netOff = true;
            return;
          }
          this.builder.post({ type: 'build', id: ++this.netId, box, data });
          this.netBox = box;
        })
        .catch(() => {
          this.netRetryAt = performance.now() + 5000;
        })
        .finally(() => {
          if (this.netPending === ctl) this.netPending = null;
        });
    }
    const now = performance.now();
    // a network just built is solved first (it is shown once it has heights); then the one shown, as the ground changes
    const next = this.next;
    const target = next ? next.net : this.net;
    const id = next ? next.id : this.netOf;
    if (!target) return;
    const key = `n${id}`;
    const due = next ? !this.queue.has(key) : this.solvedEpoch !== v.epoch && (target.version === 0 || now - this.solvedAt >= SOLVE_MS);
    if (!this.solving && !this.queue.has(key) && due) {
      this.queue.add(key, target.p.lon, target.p.lat, v.epoch, (g, epoch) => {
        if (id !== this.netOf && id !== this.next?.id) return;
        this.solving = true;
        this.solvedEpoch = epoch;
        this.solvedAt = performance.now();
        const seq = (this.drawSeq = ++this.seq);
        this.builder.post({ type: 'solve', id, seq, ground: g, widenRail: v.widenRail, widenTram: v.widenTram, light: v.light }, [g.buffer]);
        this.drawKey = drawKeyOf(v);
      });
    }
    const net = this.net;
    if (!net) return;
    const dk = drawKeyOf(v);
    if (!this.solving && net.version > 0 && dk !== this.drawKey) {
      this.drawKey = dk;
      this.drawSeq = ++this.seq;
      this.builder.post({ type: 'draw', id: this.netOf, seq: this.drawSeq, widenRail: v.widenRail, widenTram: v.widenTram, light: v.light });
    }
  }

  private dropNetwork(): void {
    this.builder.post({ type: 'drop', id: this.netOf });
    if (this.next) this.builder.post({ type: 'drop', id: this.next.id });
    this.netId++;
    this.net = null;
    this.netOf = 0;
    this.next = null;
    this.netBox = null;
    this.netDraw = null;
    this.network = null;
    this.solving = false;
    this.solvedEpoch = NaN;
    this.sleepers.clear();
    this.sleeperKey = '';
    this.farDirty = true;
    this.version++;
  }

  private keepTiles(v: TrackView): void {
    if (this.tilesOff) return;
    const want = tilesFor(v.bounds, v.zoom).map((t) => `${t.z}/${t.x}/${t.y}`);
    if (want.join() !== this.inView.join()) {
      this.inView = want;
      this.farDirty = true;
    }
    for (const key of want) {
      let t = this.tiles.get(key);
      if (!t) {
        if (this.fetching >= TILE_FETCHES) continue;
        t = { geom: null, ground: null, groundEpoch: NaN, failed: false };
        this.tiles.set(key, t);
        this.fetchTile(key, t);
        continue;
      }
      const st = t;
      if (st.geom && st.groundEpoch !== v.epoch && !this.queue.has(`t${key}`) && st.ground !== null) {
        this.queue.add(`t${key}`, st.geom.lon, st.geom.lat, v.epoch, (g, epoch) => {
          st.ground = g;
          st.groundEpoch = epoch;
          this.farDirty = true;
        });
      }
    }
    if (this.tiles.size > KEEP_TILES) {
      const keep = new Set(want);
      for (const key of [...this.tiles.keys()]) {
        if (this.tiles.size <= KEEP_TILES) break;
        if (!keep.has(key)) {
          this.tiles.delete(key);
          this.builder.post({ type: 'droptile', key });
        }
      }
    }
    // the distant lines, again when the tiles, their ground, the clip or the look have changed
    const clip = this.clip(v);
    const fk = `${clip ? `${clip.minLon},${clip.minLat}` : ''}|${v.light.toFixed(3)}|${v.widenRail.toFixed(3)}|${this.flat}`;
    if (fk !== this.farKey) {
      this.farKey = fk;
      this.farDirty = true;
    }
    if (this.farDirty && !this.farBusy) {
      const tiles: { key: string; ground: Float64Array }[] = [];
      for (const key of want) {
        const t = this.tiles.get(key);
        if (t?.geom && t.ground && t.ground.length === t.geom.lon.length) {
          tiles.push({ key, ground: t.ground });
          t.ground = null; // lent to the worker, back with its answer
        }
      }
      this.farDirty = false;
      this.farBusy = true;
      this.builder.post(
        { type: 'far', seq: ++this.farSeq, tiles, clip, flat: this.flat, widen: v.widenRail, light: v.light },
        tiles.map((t) => t.ground.buffer),
      );
    }
  }

  /** The box where the network's own track is drawn, solid: the distant lines stay out of it. */
  private clip(v: TrackView): Box | null {
    const b = this.netDraw && this.net ? this.net.box : null;
    if (!b || v.zoom < NETWORK_DROP_ZOOM) return null;
    const dLat = EDGE_FADE_M / 111_195.08;
    const dLon = dLat / Math.cos((v.lat * Math.PI) / 180);
    return { minLon: b.minLon + dLon, minLat: b.minLat + dLat, maxLon: b.maxLon - dLon, maxLat: b.maxLat - dLat };
  }

  private fetchTile(key: string, t: TileState): void {
    const [z, x, y] = key.split('/').map(Number);
    this.fetching++;
    this.deps
      .fetchTile(z, x, y, new AbortController().signal)
      .then((data) => {
        if (data === null) {
          this.tilesOff = true;
          return;
        }
        this.builder.post({ type: 'tile', key, tile: data });
      })
      .catch(() => {
        t.failed = true;
        // let go: asked again when it is in view next
        setTimeout(() => {
          if (this.tiles.get(key) === t) this.tiles.delete(key);
        }, 5000);
      })
      .finally(() => {
        this.fetching--;
      });
  }

  private keepSleepers(v: TrackView): void {
    const net = this.net;
    const w = v.sleepers;
    const key = net && w ? `${net.version}|${w.lon.toFixed(5)}|${w.lat.toFixed(5)}|${Math.round(w.radius)}|${v.widenRail.toFixed(3)}|${v.widenTram.toFixed(3)}` : '';
    if (key === this.sleeperKey) return;
    this.sleeperKey = key;
    if (net && w) net.sleepers(this.sleepers, w, v.widenRail, v.widenTram);
    else this.sleepers.clear();
    this.sleeperVersion++;
    this.version++;
  }

  private receive(m: WorkOut): void {
    switch (m.type) {
      case 'built':
        if (m.id !== this.netId) return;
        // the network shown stays until this one has its heights
        this.next = { id: m.id, net: new Network(m.index) };
        this.solving = false;
        return;
      case 'solved': {
        const next = this.next;
        if (next && m.id === next.id) {
          if (this.netOf) this.builder.post({ type: 'drop', id: this.netOf });
          this.net = next.net;
          this.netOf = next.id;
          this.next = null;
        }
        if (m.id !== this.netOf || !this.net) return;
        this.solving = false;
        this.net.setHeights(m.z, m.ground);
        if (m.seq === this.drawSeq) this.setNetDraw(m.draw);
        return;
      }
      case 'drawn':
        if (m.id !== this.netOf || m.seq !== this.drawSeq) return;
        this.setNetDraw(m.draw);
        return;
      case 'tile': {
        const t = this.tiles.get(m.key);
        if (!t) return;
        t.geom = m.geom;
        t.ground = new Float64Array(0); // none yet: read at the next frame
        t.groundEpoch = NaN;
        return;
      }
      case 'far':
        for (const r of m.tiles) {
          const t = this.tiles.get(r.key);
          if (t && t.ground === null) t.ground = r.ground;
        }
        this.farBusy = false;
        if (m.seq !== this.farSeq) return;
        this.far = m.lines;
        this.farVersion++;
        this.version++;
        return;
    }
  }

  private setNetDraw(d: DrawData): void {
    this.netDraw = d;
    this.netDrawVersion++;
    this.version++;
  }

  /**
   * The deck layers of the track, bottom up: the distant lines, then shoulders, ballast, sleepers and rails of the
   * network and of `fallback` (the stretch under trains on no track of the network), each painted over the last; the
   * cars, drawn after with the depth test, stand on top.
   */
  layers(fallback: Track | null, frame: number, fallbackSleepers: SleeperAccessors): (PathLayer | SimpleMeshLayer)[] {
    const flat = { depthCompare: 'always' as const, depthWriteEnabled: false };
    const path = (id: string, b: PathData, material: TrackMaterialKind | null, version: number, minPx = 1) =>
      new PathLayer({
        id,
        extensions: material ? TRACK_MATERIALS[material] : [],
        data: {
          length: b.count,
          startIndices: b.startIndices,
          attributes: {
            getPath: { value: b.positions, size: 3 },
            getColor: { value: b.colors, size: 4, normalized: true },
            getWidth: { value: b.widths, size: 1 },
          },
        } as never,
        _pathType: 'open',
        pickable: false,
        widthUnits: 'meters',
        widthMinPixels: minPx,
        parameters: flat,
        updateTriggers: { getPath: version, getColor: version, getWidth: version },
      });
    const sleeperLayer = (id: string, sl: SleeperBuffers, acc: SleeperAccessors, version: number) =>
      new SimpleMeshLayer({
        id,
        data: {
          length: sl.count,
          attributes: {
            getPosition: { value: sl.positions, size: 3 },
            getColor: { value: sl.colors, size: 4, normalized: true },
          },
        } as never,
        // the layer builds one transform from these two: only accessors reach it, not binary attributes
        getOrientation: acc.orientation,
        getScale: acc.scale,
        mesh: SLEEPER_MESH,
        pickable: false,
        material: CONCRETE,
        updateTriggers: { getPosition: version, getColor: version, getOrientation: version, getScale: version },
      });
    const out: (PathLayer | SimpleMeshLayer)[] = [];
    if (this.far && this.far.count > 0) out.push(path('track-far', this.far, null, this.farVersion, FAR_MIN_PX));
    type Set = { prefix: string; d: DrawData; sleepers: SleeperBuffers; acc: SleeperAccessors; version: number; sleeperVersion: number };
    const sets: Set[] = [];
    // The network's layers are always there, empty while there is no network: deck links a layer's shader program
    // when the layer first comes, on the main thread, and the GPU driver holds the thread until it is done. Here that
    // happens with the first frames, and the programs stay (a layer let go can take its program with it); the
    // fallback's layers share these programs.
    sets.push({ prefix: 'network', d: this.netDraw ?? EMPTY_DRAW, sleepers: this.sleepers, acc: this.sleeperAcc, version: this.netDrawVersion, sleeperVersion: this.sleeperVersion });
    if (fallback && fallback.ballast.count > 0)
      sets.push({ prefix: 'track', d: fallback, sleepers: fallback.sleepers, acc: fallbackSleepers, version: frame, sleeperVersion: frame });
    for (const s of sets) out.push(path(`${s.prefix}-shoulder`, s.d.shoulder, 'shoulder', s.version));
    for (const s of sets) out.push(path(`${s.prefix}-ballast`, s.d.ballast, 'ballast', s.version));
    for (const s of sets) if (s.sleepers.count > 0 || s.prefix === 'network') out.push(sleeperLayer(`${s.prefix}-sleepers`, s.sleepers, s.acc, s.sleeperVersion));
    for (const s of sets) out.push(path(`${s.prefix}-rails`, s.d.rails, 'rail', s.version));
    return out;
  }

  /** The box of the network fetched last (debug, tests). */
  networkBox(): Box | null {
    return this.netBox;
  }
}

const emptyPath = (): PathData => ({
  count: 0,
  vertices: 0,
  startIndices: new Uint32Array(1),
  positions: new Float64Array(0),
  colors: new Uint8Array(0),
  widths: new Float32Array(0),
});
const EMPTY_DRAW: DrawData = { shoulder: emptyPath(), ballast: emptyPath(), rails: emptyPath() };

const drawKeyOf = (v: TrackView) => `${v.widenRail.toFixed(3)}|${v.widenTram.toFixed(3)}|${v.light.toFixed(3)}`;

/** Whether (lon, lat) is at least `margin` metres inside `b`. */
function boxCovers(b: Box, lon: number, lat: number, margin: number): boolean {
  const dLat = margin / 111_195.08;
  const dLon = dLat / Math.cos((lat * Math.PI) / 180);
  return lon - dLon > b.minLon && lon + dLon < b.maxLon && lat - dLat > b.minLat && lat + dLat < b.maxLat;
}
