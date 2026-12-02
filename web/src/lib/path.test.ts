import { describe, expect, it } from 'vitest';
import { chordBearing, makePath, reversals } from './path';
import { eastWithJoin, pts, zigzag } from './paths.fixture';

const P: [number, number][] = [[6, 46], [6, 46.001], [6, 46.001], [6.001, 46.001]]; // north 111.195 m, zero-length, east 77.241 m

describe('makePath', () => {
  it('pose keeps heading over zero-length segments and at dwell', () => {
    const g = makePath(P);
    const o = { lon: 0, lat: 0, bearing: 0 };
    const north = makePath(P.slice(0, 2)).length; // 111.19508: the vertex, exactly
    expect(g.length).toBeCloseTo(188.436, 2);
    expect(g.poseAt(50, o).bearing).toBeCloseTo(0, 3);
    expect(g.poseAt(north, o).bearing).toBeCloseTo(89.9996, 3); // at the vertex: outgoing real segment
    expect(g.poseAt(188.436, o).bearing).toBeCloseTo(89.9996, 3); // dwelling at the end
    expect(g.poseAt(1e6, o).lon).toBeCloseTo(6.001, 6); // clamped
    expect(makePath([[6, 46], [6, 46]]).poseAt(0, o).bearing).toBe(0); // only degenerate path may be north
    expect(makePath([[6, 46.001], [6, 46.001], [6, 46]]).poseAt(0, o).bearing).toBeCloseTo(180, 3); // leading zero-length takes the first real heading
  });

  it('finds a fold where the path reverses', () => {
    expect([...makePath([[6, 46], [6, 46.001], [6, 46.0005]]).folds]).toEqual([expect.closeTo(111.195, 2)]);
  });
});

describe('folds and reversals on dense paths', () => {
  it('a zig-zag of 1 m segments turning 170° has no fold', () => {
    const g = makePath(zigzag());
    expect(g.length).toBeCloseTo(700, 0);
    expect(g.folds.length).toBe(0);
    expect(reversals(g.folds, [0, g.length]).length).toBe(0);
  });

  it('an out-and-back of 1 m segments folds once, at the far end; it is a reversal only with a stop within 30 m', () => {
    const xy: [number, number][] = [];
    for (let y = 0; y <= 500; y++) xy.push([0, y]);
    for (let y = 499; y >= 200; y--) xy.push([0, y]);
    const g = makePath(pts(xy));
    expect(g.folds.length).toBe(1);
    expect(g.folds[0]).toBeCloseTo(500, 3);
    expect([...reversals(g.folds, [0, 500, g.length])]).toEqual([g.folds[0]]);
    expect([...reversals(g.folds, [0, 529.9, g.length])]).toEqual([g.folds[0]]);
    expect(reversals(g.folds, [0, 531, g.length]).length).toBe(0); // a fold with no stop near is not a reversal
  });

  it('a 15 m sideways join and a 2 m jog are no fold; a fold-back of 25 m is one', () => {
    const spur = (len: number) => makePath(eastWithJoin(len));
    expect(spur(15).folds.length).toBe(0); // the turn over ±20 m is about 144°
    expect(spur(2).folds.length).toBe(0);
    const deep = spur(25);
    expect(deep.folds.length).toBe(1);
    expect(deep.folds[0]).toBeCloseTo(525, 3); // the far end of the spur
  });

  it('a path of one point or none has length 0 and no fold', () => {
    expect(makePath([[6, 46]]).length).toBe(0);
    expect(makePath([]).length).toBe(0);
    expect(makePath([]).folds.length).toBe(0);
  });
});

describe('chordBearing', () => {
  it('stays within 2° on a straight line of noisy 1 m segments, where segment bearings swing widely', () => {
    const xy: [number, number][] = [];
    let seed = 7;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
    for (let x = 0; x <= 600; x++) xy.push([x, 0.3 * rand()]); // ±0.15 m sideways noise, heading east (90°)
    const g = makePath(pts(xy));
    const o = { lon: 0, lat: 0, bearing: 0 };
    let swing = 0;
    for (let d = 100; d <= 500; d += 3.7) {
      swing = Math.max(swing, Math.abs(g.poseAt(d, o).bearing - 90));
      expect(Math.abs(chordBearing(g, d, 14) - 90)).toBeLessThan(2);
    }
    expect(swing).toBeGreaterThan(10); // the per-segment bearing would flicker
  });
});

