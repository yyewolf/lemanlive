import { describe, expect, it } from 'vitest';
import type { TracksResponse } from './api';
import { decodeTile, FAR_ALPHA, FAR_TUNNEL_ALPHA, layFar, Work, type TileGeom } from './track-work';

// "_m~xG_lfd@owH_pR": (6.1, 46.2) to (6.2, 46.25), as the server encodes it (precision 5)
const LINE = '_m~xG_lfd@owH_pR';

describe('decodeTile', () => {
  it('lays every line end to end, with where each starts', () => {
    const g = decodeTile({ lines: [LINE, LINE], kinds: [1, 8], structs: [0, 1] });
    expect(Array.from(g.starts)).toEqual([0, 2, 4]);
    expect(g.lon[0]).toBeCloseTo(6.1, 5);
    expect(g.lat[1]).toBeCloseTo(46.25, 5);
    expect(Array.from(g.kinds)).toEqual([1, 8]);
    expect(Array.from(g.structs)).toEqual([0, 1]);
  });
});

describe('layFar', () => {
  const geom = (): TileGeom => ({
    lon: Float64Array.from([6.5, 6.51, 6.52, 6.53]),
    lat: Float64Array.from([46.5, 46.5, 46.5, 46.5]),
    starts: Uint32Array.from([0, 4]),
    kinds: Uint8Array.from([1]),
    structs: Uint8Array.from([0]),
  });

  it('draws a line on its ground, faint in a tunnel', () => {
    const out = layFar([{ geom: geom(), ground: Float64Array.from([400, 410, 420, 430]) }], null, false, 1, 1);
    expect(out.count).toBe(1);
    expect(out.vertices).toBe(4);
    expect(out.positions[2 * 3 + 2]).toBe(420);
    expect(out.colors[3]).toBe(FAR_ALPHA);
    const t = { ...geom(), structs: Uint8Array.from([1]) };
    expect(layFar([{ geom: t, ground: Float64Array.from([400, 410, 420, 430]) }], null, false, 1, 1).colors[3]).toBe(FAR_TUNNEL_ALPHA);
  });

  it('breaks the line where the ground is not known yet, unless the map is flat', () => {
    const ground = Float64Array.from([400, 0, 420, 430]);
    const out = layFar([{ geom: geom(), ground }], null, false, 1, 1);
    expect(out.count).toBe(1); // the lone first point is no line
    expect(out.vertices).toBe(2);
    const flat = layFar([{ geom: geom(), ground }], null, true, 1, 1);
    expect(flat.vertices).toBe(4);
    expect(flat.positions[2]).toBe(0);
  });

  it('leaves out what lies inside the clip, where the near track is drawn', () => {
    const clip = { minLon: 6.505, minLat: 46.4, maxLon: 6.535, maxLat: 46.6 };
    const out = layFar([{ geom: geom(), ground: Float64Array.from([400, 410, 420, 430]) }], clip, false, 1, 1);
    // 6.5 -> 6.51 crosses into the clip and is kept; 6.51 -> 6.52 -> 6.53 lies inside
    expect(out.count).toBe(1);
    expect(out.vertices).toBe(2);
  });
});

describe('Work', () => {
  const tracks: TracksResponse = { nodes: [6.5, 46.5, 6.51, 46.5, 6.52, 46.5], edges: [0, 1, 1, 0, 1, 2, 1, 0] };
  const box = { minLon: 6.4, minLat: 46.4, maxLon: 6.6, maxLat: 46.6 };

  it('builds, solves and draws a network, and forgets it when dropped', () => {
    const w = new Work();
    const built = w.handle({ type: 'build', id: 1, box, data: tracks });
    expect(built?.[0].type).toBe('built');
    if (built?.[0].type !== 'built') return;
    const n = built[0].index.lon.length;
    expect(n).toBeGreaterThan(3);
    const ground = new Float64Array(n).fill(450);
    const solved = w.handle({ type: 'solve', id: 1, seq: 1, ground, widenRail: 1, widenTram: 1, light: 1 });
    expect(solved?.[0].type).toBe('solved');
    if (solved?.[0].type !== 'solved') return;
    expect(solved[0].z[0]).toBeCloseTo(450, 1);
    expect(solved[0].draw.rails.count).toBe(2);
    const drawn = w.handle({ type: 'draw', id: 1, seq: 2, widenRail: 2, widenTram: 1, light: 0.5 });
    expect(drawn?.[0].type).toBe('drawn');
    w.handle({ type: 'drop', id: 1 });
    expect(w.handle({ type: 'draw', id: 1, seq: 3, widenRail: 1, widenTram: 1, light: 1 })).toBeNull();
  });

  it('decodes tiles once and lays the distant lines from them, giving the ground back', () => {
    const w = new Work();
    const t = w.handle({ type: 'tile', key: '10/1/2', tile: { lines: [LINE], kinds: [1], structs: [0] } });
    expect(t?.[0].type).toBe('tile');
    const ground = Float64Array.from([400, 420]);
    const far = w.handle({ type: 'far', seq: 1, tiles: [{ key: '10/1/2', ground }], clip: null, flat: false, widen: 1, light: 1 });
    expect(far?.[0].type).toBe('far');
    if (far?.[0].type !== 'far') return;
    expect(far[0].lines.count).toBe(1);
    expect(far[0].tiles[0].ground).toBe(ground);
    w.handle({ type: 'droptile', key: '10/1/2' });
    const none = w.handle({ type: 'far', seq: 2, tiles: [{ key: '10/1/2', ground }], clip: null, flat: false, widen: 1, light: 1 });
    expect(none?.[0].type === 'far' && none[0].lines.count).toBe(0);
  });
});
