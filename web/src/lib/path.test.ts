import { describe, expect, it } from 'vitest';
import { makePath } from './path';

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

  it('finds a cusp where the path reverses', () => {
    expect([...makePath([[6, 46], [6, 46.001], [6, 46.0005]]).cusps]).toEqual([expect.closeTo(111.195, 2)]);
  });
});
