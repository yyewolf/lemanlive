import type { Box, TracksResponse } from './api';
import { buildParts, drawNetwork, solveHeights, type NetDraw, type NetIndex, type NetParts } from './network';
import { decodePolyline } from './polyline';
import { PathBuffers } from './track';

// The heavy part of the track, done off the main thread (track-worker.ts runs `handle` in a Web Worker; tests and a
// browser without workers run it in place, see track-scene.ts): building the network around the view, solving its
// heights, filling its draw buffers; decoding track tiles and laying their lines. The main thread only reads the
// ground under the samples (the map is there) and sends it here.

/** The paths of a PathBuffers, as they cross between threads. */
export type PathData = Pick<PathBuffers, 'count' | 'vertices' | 'startIndices' | 'positions' | 'colors' | 'widths'>;
export type DrawData = { shoulder: PathData; ballast: PathData; rails: PathData };

/** A decoded track tile: its lines' points, the first point of each line (and one past the last), kinds, structures. */
export type TileGeom = { lon: Float64Array; lat: Float64Array; starts: Uint32Array; kinds: Uint8Array; structs: Uint8Array };

export type TrackTileData = { lines: string[]; kinds: number[]; structs: number[] };

export type WorkIn =
  | { type: 'build'; id: number; box: Box; data: TracksResponse }
  | { type: 'solve'; id: number; seq: number; ground: Float64Array; widenRail: number; widenTram: number; light: number }
  | { type: 'draw'; id: number; seq: number; widenRail: number; widenTram: number; light: number }
  | { type: 'drop'; id: number }
  | { type: 'tile'; key: string; tile: TrackTileData }
  | { type: 'droptile'; key: string }
  | { type: 'far'; seq: number; tiles: { key: string; ground: Float64Array }[]; clip: Box | null; flat: boolean; widen: number; light: number };

export type WorkOut =
  | { type: 'built'; id: number; index: NetIndex }
  | { type: 'solved'; id: number; seq: number; z: Float64Array; ground: Float64Array; draw: DrawData }
  | { type: 'drawn'; id: number; seq: number; draw: DrawData }
  | { type: 'tile'; key: string; geom: TileGeom }
  | { type: 'far'; seq: number; lines: PathData; tiles: { key: string; ground: Float64Array }[] };

export type Reply = [WorkOut, Transferable[]] | null;

/** The colour, opacity and width (metres, before widening) of a distant track line by kind and structure. */
export const FAR_RGB: [number, number, number] = [92, 92, 94];
export const FAR_TRAM_RGB: [number, number, number] = [80, 80, 84];
export const FAR_ALPHA = 190;
export const FAR_TUNNEL_ALPHA = 50;
export const FAR_W = 2.4;

const K_TRAM_ONLY = 8;

/** The state of one worker: the networks it built (by id) and the tiles it decoded (by key). */
export class Work {
  private nets = new Map<number, { parts: NetParts; z: Float64Array | null; ground: Float64Array | null }>();
  private tiles = new Map<string, TileGeom>();

  handle(m: WorkIn): Reply {
    switch (m.type) {
      case 'build': {
        const parts = buildParts(m.box, m.data);
        this.nets.set(m.id, { parts, z: null, ground: null });
        // copies for the main thread, which keeps them: this side keeps its own
        const index: NetIndex = {
          box: m.box,
          lon: parts.lon.slice(),
          lat: parts.lat.slice(),
          segA: parts.segA.slice(),
          segB: parts.segB.slice(),
          chainOff: parts.chainOff.slice(),
          chainS: parts.chainS.slice(),
          chainDist: parts.chainDist.slice(),
          chainKind: parts.chainKind.slice(),
        };
        const t = [index.lon, index.lat, index.segA, index.segB, index.chainOff, index.chainS, index.chainDist, index.chainKind].map((a) => a.buffer);
        return [{ type: 'built', id: m.id, index }, t];
      }
      case 'solve': {
        const net = this.nets.get(m.id);
        if (!net) return null;
        const z = solveHeights(net.parts, m.ground, net.z ?? undefined);
        net.z = z;
        net.ground = m.ground.slice();
        const draw = drawData(drawNetwork(net.parts, z, net.ground, m.widenRail, m.widenTram, m.light));
        const zc = z.slice();
        return [{ type: 'solved', id: m.id, seq: m.seq, z: zc, ground: m.ground, draw }, [zc.buffer, m.ground.buffer, ...transfers(draw)]];
      }
      case 'draw': {
        const net = this.nets.get(m.id);
        if (!net || !net.z || !net.ground) return null;
        const draw = drawData(drawNetwork(net.parts, net.z, net.ground, m.widenRail, m.widenTram, m.light));
        return [{ type: 'drawn', id: m.id, seq: m.seq, draw }, transfers(draw)];
      }
      case 'drop':
        this.nets.delete(m.id);
        return null;
      case 'tile': {
        const geom = decodeTile(m.tile);
        this.tiles.set(m.key, geom);
        const copy: TileGeom = { lon: geom.lon.slice(), lat: geom.lat.slice(), starts: geom.starts.slice(), kinds: geom.kinds.slice(), structs: geom.structs.slice() };
        return [{ type: 'tile', key: m.key, geom: copy }, [copy.lon.buffer, copy.lat.buffer, copy.starts.buffer, copy.kinds.buffer, copy.structs.buffer]];
      }
      case 'droptile':
        this.tiles.delete(m.key);
        return null;
      case 'far': {
        const lines = layFar(m.tiles.map((t) => ({ geom: this.tiles.get(t.key), ground: t.ground })), m.clip, m.flat, m.widen, m.light);
        const data = pathData(lines);
        // the ground arrays go back: the main thread keeps them for the next time
        return [{ type: 'far', seq: m.seq, lines: data, tiles: m.tiles }, [...pathTransfers(data), ...m.tiles.map((t) => t.ground.buffer)]];
      }
    }
  }
}

function pathData(b: PathBuffers): PathData {
  return {
    count: b.count,
    vertices: b.vertices,
    startIndices: b.startIndices.slice(0, b.count + 1),
    positions: b.positions.slice(0, b.vertices * 3),
    colors: b.colors.slice(0, b.vertices * 4),
    widths: b.widths.slice(0, b.vertices),
  };
}
const pathTransfers = (d: PathData): Transferable[] => [d.startIndices.buffer, d.positions.buffer, d.colors.buffer, d.widths.buffer];
const drawData = (d: NetDraw): DrawData => ({ shoulder: pathData(d.shoulder), ballast: pathData(d.ballast), rails: pathData(d.rails) });
const transfers = (d: DrawData): Transferable[] => [...pathTransfers(d.shoulder), ...pathTransfers(d.ballast), ...pathTransfers(d.rails)];

export function decodeTile(t: TrackTileData): TileGeom {
  const lines = t.lines.map(decodePolyline);
  const n = lines.reduce((s, l) => s + l.length, 0);
  const lon = new Float64Array(n);
  const lat = new Float64Array(n);
  const starts = new Uint32Array(lines.length + 1);
  let k = 0;
  lines.forEach((l, i) => {
    starts[i] = k;
    for (const [x, y] of l) {
      lon[k] = x;
      lat[k++] = y;
    }
  });
  starts[lines.length] = k;
  return { lon, lat, starts, kinds: Uint8Array.from(t.kinds), structs: Uint8Array.from(t.structs) };
}

/**
 * The distant track: every line of the tiles, at the height of the ground under its points (unknown, 0, splits a line
 * there, unless the map is flat), and not inside `clip` (the box where the network's own track is drawn).
 */
export function layFar(tiles: { geom: TileGeom | undefined; ground: Float64Array }[], clip: Box | null, flat: boolean, widen: number, light: number): PathBuffers {
  const out = new PathBuffers();
  out.light = light;
  const inClip = (lon: number, lat: number) => !!clip && lon > clip.minLon && lon < clip.maxLon && lat > clip.minLat && lat < clip.maxLat;
  for (const { geom: g, ground } of tiles) {
    if (!g || ground.length !== g.lon.length) continue;
    for (let l = 0; l + 1 < g.starts.length; l++) {
      const tram = g.kinds[l] === K_TRAM_ONLY;
      const rgb = tram ? FAR_TRAM_RGB : FAR_RGB;
      const alpha = g.structs[l] === 1 ? FAR_TUNNEL_ALPHA : FAR_ALPHA;
      const width = (tram ? FAR_W * 0.7 : FAR_W) * widen;
      // runs of drawable points: known ground, and no segment wholly inside the clip
      let run: number[] = [];
      const flush = () => {
        if (run.length >= 2) {
          out.begin(run.length);
          for (const i of run) out.push(g.lon[i], g.lat[i], flat ? 0 : ground[i], rgb, alpha, width);
          out.end();
        }
        run = [];
      };
      for (let i = g.starts[l]; i < g.starts[l + 1]; i++) {
        const known = flat || ground[i] > 0;
        if (!known) {
          flush();
          continue;
        }
        const prev = run.length ? run[run.length - 1] : -1;
        if (prev >= 0 && inClip(g.lon[prev], g.lat[prev]) && inClip(g.lon[i], g.lat[i])) {
          flush();
        }
        run.push(i);
      }
      flush();
    }
  }
  return out;
}
