import { describe, expect, it } from 'vitest';
import { makePath } from './path';
import { Rail, railFor, smoothingFor, STEP_M, underOpacity, UNDER_FROM_M, UNDER_FULL_M } from './rail';
import { GHOST, TUNNEL, type Structs } from './structures';

const M_PER_DEG = 111195.0802;
const northPath = (m: number) => makePath([[6, 46], [6, 46 + m / M_PER_DEG]]);
/** Ground at `height(metres north of 46°)`. */
const ground = (height: (n: number) => number) => (_: number, lat: number) => height((lat - 46) * M_PER_DEG);

describe('Rail', () => {
  it('keeps a steady slope exactly, ends included', () => {
    const r = new Rail(northPath(5000), undefined, 600).use(ground((n) => 400 + 0.02 * n), 1);
    for (const d of [0, 10, 300, 2500, 4990, 5000]) expect(r.z(d)).toBeCloseTo(400 + 0.02 * d, 3);
  });

  it('flattens bumps: under a crest, over a hollow, meeting the ground at the ends', () => {
    // a 40 m hill 200 m wide at 2 km, a 30 m hollow at 3.5 km, flat at 500 m elsewhere
    const h = (n: number) => 500 + Math.max(0, 40 - 0.4 * Math.abs(n - 2000)) - Math.max(0, 30 - 0.3 * Math.abs(n - 3500));
    const r = new Rail(northPath(5000), undefined, 600).use(ground(h), 1);
    expect(r.z(2000)).toBeLessThan(510); // through the hill, not over it
    expect(r.z(2000)).toBeGreaterThan(500);
    expect(r.z(3500)).toBeGreaterThan(490); // over the hollow
    expect(r.z(0)).toBeCloseTo(500, 6);
    expect(r.z(5000)).toBeCloseTo(500, 6);
    // and its grade stays gentle where the ground's is 40 %
    let steepest = 0;
    for (let d = 0; d < 5000; d += 10) steepest = Math.max(steepest, Math.abs(r.z(d + 10) - r.z(d)) / 10);
    expect(steepest).toBeLessThan(0.05);
  });

  it('takes tunnels and bridges as its track before smoothing', () => {
    const S: Structs = [[900, 3100, TUNNEL]];
    const r = new Rail(northPath(4000), S, 600).use(ground((n) => (n > 1000 && n < 3000 ? 900 : 400)), 1);
    for (const d of [0, 1500, 2000, 3500]) expect(r.z(d)).toBeCloseTo(400, 6);
  });

  it('reads the ground again once it has changed, and not before', () => {
    let calls = 0;
    let level = 400;
    const g = () => (calls++, level);
    const r = new Rail(northPath(2000), undefined, 200);
    expect(r.use(g, 1).z(1000)).toBeCloseTo(400, 6);
    const first = calls;
    expect(r.use(g, 1).z(1010)).toBeCloseTo(400, 6);
    expect(calls).toBe(first);
    level = 600;
    expect(r.use(g, 1).z(1000)).toBeCloseTo(400, 6);
    expect(r.use(g, 2).z(1000)).toBeCloseTo(600, 6);
  });

  it('handles a path shorter than a step', () => {
    const r = new Rail(northPath(5), undefined, 600).use(ground((n) => 300 + n), 1);
    expect(r.last).toBe(1);
    expect(r.z(0)).toBeCloseTo(300, 3);
    expect(r.z(5)).toBeCloseTo(305, 3);
    expect(STEP_M).toBeGreaterThan(5);
  });
});

describe('railFor', () => {
  it('is shared by a path and mode, none for buses, boats and cable cars', () => {
    const g = northPath(1000);
    expect(railFor(g, undefined, 'rail')).toBe(railFor(g, undefined, 'rail'));
    expect(railFor(g, [[1, 2, 1]], 'rail')).toBe(railFor(g, [[1, 2, 1]], 'rail')); // equal copies
    expect(railFor(g, undefined, 'tram')).not.toBe(railFor(g, undefined, 'rail'));
    for (const m of ['bus', 'boat', 'cablecar'] as const) expect(railFor(g, undefined, m)).toBeUndefined();
    expect(smoothingFor('rail')).toBeGreaterThan(smoothingFor('tram'));
  });
});

describe('underOpacity', () => {
  it('is solid above and near the ground, faint deep under it', () => {
    expect(underOpacity(-20)).toBe(1);
    expect(underOpacity(UNDER_FROM_M)).toBe(1);
    expect(underOpacity((UNDER_FROM_M + UNDER_FULL_M) / 2)).toBeCloseTo((1 + GHOST) / 2, 9);
    expect(underOpacity(UNDER_FULL_M)).toBeCloseTo(GHOST, 9);
    expect(underOpacity(100)).toBeCloseTo(GHOST, 9);
  });
});
