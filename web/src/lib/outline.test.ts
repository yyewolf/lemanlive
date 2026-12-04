import { describe, expect, it } from 'vitest';
import { makePath } from './path';
import { BodyLine, labelOffset } from './outline';

const M = 111195.0802;
const north: [number, number][] = [[6, 46], [6, 46 + 1000 / M]];
const body = (dims = { cars: 8, carLength: 26, gap: 1 }, mid = 500) => {
  const geom = makePath(north);
  return { geom, drawDist: mid, dims };
};

describe('BodyLine', () => {
  it('runs along the centreline of a straight train: front end, 8 centres, rear end', () => {
    const o = new BodyLine();
    const n = o.fill(body());
    expect(n).toBe(10); // cars + 2
    // car centres 94.5 - 27 i metres ahead of the midpoint (500 m); the ends half a car (13 m) beyond
    const lat = (m: number) => 46 + m / M;
    const want = [500 + 94.5 + 13, ...Array.from({ length: 8 }, (_, i) => 500 + 94.5 - 27 * i), 500 + 94.5 - 7 * 27 - 13];
    for (let i = 0; i < n; i++) {
      expect(o.points[i * 2]).toBeCloseTo(6, 9);
      expect(o.points[i * 2 + 1]).toBeCloseTo(lat(want[i]), 8);
    }
  });

  it('a single car (a bus) gets a short line: front end, centre, rear end', () => {
    const o = new BodyLine();
    const n = o.fill(body({ cars: 1, carLength: 12, gap: 1 }));
    expect(n).toBe(3);
    expect(o.points[1]).toBeCloseTo(46 + (500 + 6) / M, 8);
    expect(o.points[3]).toBeCloseTo(46 + 500 / M, 8);
    expect(o.points[5]).toBeCloseTo(46 + (500 - 6) / M, 8);
  });

  it('follows a train that heads east, and reuses its array', () => {
    const east: [number, number][] = [[6, 46], [6 + 1000 / (M * Math.cos((46 * Math.PI) / 180)), 46]];
    const o = new BodyLine();
    o.fill({ geom: makePath(east), drawDist: 500, dims: { cars: 2, carLength: 20, gap: 0 } });
    expect(o.count).toBe(4);
    for (let i = 0; i < 4; i++) expect(o.points[i * 2 + 1]).toBeCloseTo(46, 7);
    expect(o.points[0]).toBeGreaterThan(o.points[2]); // the front end is east of the first centre
    const arr = o.points;
    o.fill(body());
    expect(o.points).toBe(arr); // 10 points fit in the first allocation (32 numbers)
    o.fill({ geom: makePath(north), drawDist: 500, dims: { cars: 30, carLength: 10, gap: 1 } });
    expect(o.points.length).toBe(64); // 32 points: grown by doubling from 32 numbers
  });
});

describe('labelOffset', () => {
  it('puts the label above a sideways body, beside an upright one, in between along the normal', () => {
    const out: [number, number] = [0, 0];
    expect(labelOffset(1, 0, 10, 40, 18, 4, 18, out)).toEqual([0, -(10 + 4 + 9)]);
    expect(labelOffset(-5, 0, 10, 40, 18, 4, 18, out)).toEqual([0, -23]); // same body, other way round
    expect(labelOffset(0, 1, 10, 40, 18, 4, 18, out)).toEqual([10 + 4 + 20, 0]); // upright body: to the right
    const d = labelOffset(1, 1, 10, 40, 18, 4, 18, out);
    expect(d[1]).toBeLessThan(0);
    // the label box corners stay outside the body: distance of the box centre to the body line exceeds half + gap
    expect(Math.abs(d[0] * Math.SQRT1_2 - d[1] * Math.SQRT1_2) * 1).toBeCloseTo(10 + 4 + (40 / 2 + 18 / 2) * Math.SQRT1_2, 6);
    expect(labelOffset(1, 0, 1, 40, 18, 4, 18, out)).toEqual([0, -18]); // a thin body: the usual rise
  });
});
