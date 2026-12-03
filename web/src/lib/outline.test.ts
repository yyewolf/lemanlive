import { describe, expect, it } from 'vitest';
import { makePath } from './path';
import { hiddenFarRim, labelOffset, Outline, outlineWidthMetres, outlineWidthPx, RIM_PX } from './outline';

const M = 111195.0802;
const north: [number, number][] = [[6, 46], [6, 46 + 1000 / M]];
const body = (dims = { cars: 8, carLength: 26, gap: 1 }, mid = 500) => {
  const geom = makePath(north);
  return { geom, drawDist: mid, dims };
};
// 78271.517 cos(46.4 deg) / 2^z metres per pixel, as in meshes.ts
const mpp = (z: number) => (78271.517 * Math.cos((46.4 * Math.PI) / 180)) / 2 ** z;

describe('outline width', () => {
  it('is the drawn width plus a 3 px rim each side, at any zoom', () => {
    // railcar 2.9 m: at 16.2 boosted to exactly 6 px, so 12 px in all
    expect(RIM_PX).toBe(3);
    expect(outlineWidthPx('railcar', 16.2, mpp(16.2))).toBeCloseTo(6 + 6, 9);
    // at 18 the body is true scale: 2.9 / 0.205908 = 14.084 px, plus 6
    expect(outlineWidthPx('railcar', 18, mpp(18))).toBeCloseTo(2.9 / mpp(18) + 6, 9);
    expect(outlineWidthPx('railcar', 18, mpp(18))).toBeCloseTo(20.0840, 3);
    // a tram (2.4 m) at 16.2 is boosted to 6 px as well; a boat (9 m) at 18 is 43.71 px
    expect(outlineWidthPx('tramcar', 16.2, mpp(16.2))).toBeCloseTo(12, 9);
    expect(outlineWidthPx('boat', 18, mpp(18))).toBeCloseTo(9 / mpp(18) + 6, 9);
    expect(outlineWidthMetres('railcar', 18, 0.5)).toBeCloseTo(2.9 + 3, 9);
  });
});

describe('Outline', () => {
  it('runs along the centreline of a straight train: front end, 8 centres, rear end, the two ends pushed 3 px on', () => {
    const o = new Outline();
    const n = o.fill(body(), 0.5);
    expect(n).toBe(10); // cars + 2
    // car centres 94.5 - 27 i metres ahead of the midpoint (500 m); the ends half a car (13 m) beyond; 3 px = 1.5 m more
    const lat = (m: number) => 46 + m / M;
    const want = [500 + 94.5 + 13 + 1.5, ...Array.from({ length: 8 }, (_, i) => 500 + 94.5 - 27 * i), 500 + 94.5 - 7 * 27 - 13 - 1.5];
    for (let i = 0; i < n; i++) {
      expect(o.points[i * 2]).toBeCloseTo(6, 9);
      expect(o.points[i * 2 + 1]).toBeCloseTo(lat(want[i]), 8);
    }
  });

  it('a single car (a bus) gets a short band: front end, centre, rear end', () => {
    const o = new Outline();
    const n = o.fill(body({ cars: 1, carLength: 12, gap: 1 }), 0.4);
    expect(n).toBe(3);
    expect(o.points[1]).toBeCloseTo(46 + (500 + 6 + 1.2) / M, 8);
    expect(o.points[3]).toBeCloseTo(46 + 500 / M, 8);
    expect(o.points[5]).toBeCloseTo(46 + (500 - 6 - 1.2) / M, 8);
  });

  it('follows a train that heads east, and reuses its array', () => {
    const east: [number, number][] = [[6, 46], [6 + 1000 / (M * Math.cos((46 * Math.PI) / 180)), 46]];
    const o = new Outline();
    o.fill({ geom: makePath(east), drawDist: 500, dims: { cars: 2, carLength: 20, gap: 0 } }, 1);
    expect(o.count).toBe(4);
    for (let i = 0; i < 4; i++) expect(o.points[i * 2 + 1]).toBeCloseTo(46, 7);
    expect(o.points[0]).toBeGreaterThan(o.points[2]); // the front end is east of the first centre
    const arr = o.points;
    o.fill(body(), 1);
    expect(o.points).toBe(arr); // 10 points fit in the first allocation (32 numbers)
    o.fill({ geom: makePath(north), drawDist: 500, dims: { cars: 30, carLength: 10, gap: 1 } }, 1);
    expect(o.points.length).toBe(64); // 32 points: grown by doubling from 32 numbers
  });
});

describe('the far rim on a tilted map', () => {
  it('hides the body height times tan(pitch), nothing when flat, capped at pitch 60', () => {
    expect(hiddenFarRim(4.2, 0)).toBe(0);
    expect(hiddenFarRim(4.2, 45)).toBeCloseTo(4.2, 9);
    expect(hiddenFarRim(4.2, 50)).toBeCloseTo(4.2 * 1.19175359, 6);
    expect(hiddenFarRim(4.2, 80)).toBeCloseTo(4.2 * Math.sqrt(3), 9);
    expect(outlineWidthMetres('railcar', 18, 0.5, 5)).toBeCloseTo(2.9 + 3 + 5, 9);
  });

  const east: [number, number][] = [[6, 46], [6 + 1000 / (M * Math.cos((46 * Math.PI) / 180)), 46]];
  const along = (b: [number, number][]) => ({ geom: makePath(b), drawDist: 500, dims: { cars: 2, carLength: 20, gap: 0 } });

  it('moves the band half of it toward the side the camera looks to, and reports the widening', () => {
    const o = new Outline();
    o.fill(along(east), 1);
    const flat = Array.from(o.points.slice(0, 8));
    o.fill(along(east), 1, 5, 0); // camera looks north
    expect(o.far).toBeCloseTo(5, 9);
    for (let i = 0; i < 4; i++) {
      expect(o.points[i * 2]).toBeCloseTo(flat[i * 2], 9);
      expect(o.points[i * 2 + 1] - flat[i * 2 + 1]).toBeCloseTo(2.5 / M, 9);
    }
    o.fill(along(east), 1, 5, 180); // looking south: the other side
    for (let i = 0; i < 4; i++) expect(o.points[i * 2 + 1] - flat[i * 2 + 1]).toBeCloseTo(-2.5 / M, 9);
    o.fill(along(east), 1, 5, 90); // looking along the train: nothing hides sideways
    expect(o.far).toBeCloseTo(0, 3);
    for (let i = 0; i < 8; i++) expect(o.points[i]).toBeCloseTo(flat[i], 6);
    o.fill(along(east), 1, 0, 0);
    expect(o.far).toBe(0);
  });
});

describe('labelOffset', () => {
  it('puts the label above a sideways band, beside an upright one, in between along the normal', () => {
    const out: [number, number] = [0, 0];
    expect(labelOffset(1, 0, 10, 40, 18, 4, 18, out)).toEqual([0, -(10 + 4 + 9)]);
    expect(labelOffset(-5, 0, 10, 40, 18, 4, 18, out)).toEqual([0, -23]); // same band, other way round
    expect(labelOffset(0, 1, 10, 40, 18, 4, 18, out)).toEqual([10 + 4 + 20, 0]); // vertical band: to the right
    const d = labelOffset(1, 1, 10, 40, 18, 4, 18, out);
    expect(d[1]).toBeLessThan(0);
    // the label box corners stay outside the band: distance of the box centre to the band line exceeds half + gap
    expect(Math.abs(d[0] * Math.SQRT1_2 - d[1] * Math.SQRT1_2) * 1).toBeCloseTo(10 + 4 + (40 / 2 + 18 / 2) * Math.SQRT1_2, 6);
    expect(labelOffset(1, 0, 1, 40, 18, 4, 18, out)).toEqual([0, -18]); // a thin band: the usual rise
  });
});
