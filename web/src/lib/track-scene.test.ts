import { describe, expect, it, vi } from 'vitest';
import type { Box, TrackTileResponse, TracksResponse } from './api';
import { GroundQueue, inlineBuilder, tilesFor, tileZoomFor, TrackScene, type TrackView } from './track-scene';

const LINE = '_m~xG_lfd@owH_pR'; // (6.1, 46.2) to (6.2, 46.25)

const view = (over: Partial<TrackView> = {}): TrackView => ({
  zoom: 11,
  lon: 6.15,
  lat: 46.22,
  bounds: { minLon: 6.05, minLat: 46.15, maxLon: 6.25, maxLat: 46.3 },
  mpp: 50,
  relief: true,
  epoch: 1,
  light: 1,
  widenRail: 1,
  widenTram: 1,
  sleepers: null,
  ...over,
});

/** Runs frames until `done`, letting the fetches and the (in place) builder answer between them. */
async function frames(s: TrackScene, v: TrackView, ground: (lon: number, lat: number) => number, done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) {
    s.frame(v, ground);
    await new Promise((r) => setTimeout(r, 0));
  }
  expect(done()).toBe(true);
}

describe('tiles', () => {
  it('a tile zoom one under the map, within the range', () => {
    expect(tileZoomFor(12.4)).toBe(11);
    expect(tileZoomFor(3)).toBe(5);
    expect(tileZoomFor(18)).toBe(14);
  });

  it('covers the box, coarser when it would take too many', () => {
    const b: Box = { minLon: 6.5, minLat: 46.5, maxLon: 6.6, maxLat: 46.55 };
    const ts = tilesFor(b, 11);
    expect(ts.every((t) => t.z === 10)).toBe(true);
    expect(ts.length).toBeGreaterThanOrEqual(1);
    const wide = tilesFor({ minLon: 5, minLat: 45, maxLon: 11, maxLat: 48 }, 15);
    expect(wide.length).toBeLessThanOrEqual(48);
    expect(wide[0].z).toBeLessThan(14);
  });
});

describe('GroundQueue', () => {
  it('reads every point and hands them over once done; a new job under a key replaces the old', () => {
    const q = new GroundQueue();
    const done = vi.fn();
    q.add('a', Float64Array.from([1, 2]), Float64Array.from([0, 0]), 1, () => done('old'));
    q.add('a', Float64Array.from([3, 4]), Float64Array.from([0, 0]), 2, (out, epoch) => done(Array.from(out), epoch));
    expect(q.has('a')).toBe(true);
    q.run((lon) => lon * 10, 100);
    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith([30, 40], 2);
    expect(q.has('a')).toBe(false);
  });
});

describe('TrackScene', () => {
  it('draws the distant lines of the tiles in view, on the ground, at any zoom', async () => {
    const fetchTile = vi.fn(async (): Promise<TrackTileResponse> => ({ lines: [LINE], kinds: [1], structs: [0] }));
    const fetchTracks = vi.fn(async (): Promise<TracksResponse | null> => null);
    const s = new TrackScene({ fetchTracks, fetchTile, builder: inlineBuilder() });
    const v = view();
    await frames(s, v, () => 400, () => s.layers(null, 0, null as never).some((l) => l.id === 'track-far'));
    expect(fetchTracks).not.toHaveBeenCalled(); // far from the network zoom
    const versionBefore = s.version;
    s.frame(v, () => 400);
    await new Promise((r) => setTimeout(r, 0));
    s.frame(v, () => 400);
    expect(s.version).toBe(versionBefore); // nothing changed: nothing drawn again
  });

  it('has the network layers from the start, empty, so their shaders are built before any network is there', () => {
    const fetchTile = vi.fn(async (): Promise<TrackTileResponse | null> => null);
    const fetchTracks = vi.fn(async (): Promise<TracksResponse | null> => null);
    const s = new TrackScene({ fetchTracks, fetchTile, builder: inlineBuilder() });
    const layers = s.layers(null, 0, null as never);
    const ids = ['network-shoulder', 'network-ballast', 'network-sleepers', 'network-rails'];
    expect(layers.map((l) => l.id)).toEqual(ids);
    for (const l of layers) expect((l.props.data as { length: number }).length).toBe(0);
  });

  it('builds the network near the view, solves it on the ground and sets it for the cars', async () => {
    const nodes = [6.5, 46.5, 6.51, 46.5, 6.52, 46.5];
    const fetchTracks = vi.fn(async (): Promise<TracksResponse | null> => ({ nodes, edges: [0, 1, 1, 0, 1, 2, 1, 0] }));
    const fetchTile = vi.fn(async (): Promise<TrackTileResponse | null> => null);
    const s = new TrackScene({ fetchTracks, fetchTile, builder: inlineBuilder() });
    const v = view({ zoom: 16, lon: 6.51, lat: 46.5, bounds: { minLon: 6.505, minLat: 46.497, maxLon: 6.515, maxLat: 46.503 }, mpp: 1 });
    await frames(s, v, () => 450, () => s.network !== null);
    expect(s.network!.zAt(6.51, 46.5)).toBeCloseTo(450, 1);
    const rails = () => s.layers(null, 0, null as never).find((l) => l.id === 'network-rails');
    await frames(s, v, () => 450, () => ((rails()?.props.data as { length: number }).length ?? 0) > 0);
    expect(fetchTracks).toHaveBeenCalledTimes(1);
    // zoomed far out the network is let go
    s.frame(view({ zoom: 10 }), () => 450);
    expect(s.network).toBeNull();
  });
});
