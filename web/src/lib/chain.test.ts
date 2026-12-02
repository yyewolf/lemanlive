import { describe, expect, it } from 'vitest';
import { carDistances, carLengthOn, carScale, dimsFor, drawDistance, legAt, placeOnPath, trainLength } from './chain';
import { makePath, reversals } from './path';
import { zigzag } from './paths.fixture';

describe('chain', () => {
  it('clamps the midpoint inside the leg, or the whole path when the leg is shorter than the train', () => {
    expect(drawDistance(1000, 0, 1000, 150, 1000)).toBe(925);
    expect(drawDistance(0, 0, 1000, 150, 1000)).toBe(75);
    expect(drawDistance(500, 0, 1000, 150, 1000)).toBe(500);
    expect(drawDistance(30, 0, 60, 150, 1000)).toBe(75); // leg of 60 m: clamped to the path, not the leg
    expect(drawDistance(980, 940, 1000, 150, 1000)).toBe(925);
    expect(drawDistance(30, 0, 60, 150, 100)).toBe(50); // path shorter than the train: its middle
    const out = new Float64Array(8);
    const n = carDistances(925, 1000, { cars: 4, carLength: 36.5, gap: 1 }, out); // L = 149
    expect(n).toBe(4);
    expect([...out.slice(0, 4)]).toEqual([981.25, 943.75, 906.25, 868.75]);
  });

  it('shrinks cars only when the whole path is shorter than the train, never below half; then one nominal car', () => {
    const d = { cars: 4, carLength: 36.5, gap: 1 }; // L = 149
    expect(carScale(1000, d)).toBe(1);
    expect(carScale(149, d)).toBe(1);
    expect(carScale(100, d)).toBeCloseTo(100 / 149, 12);
    expect(carScale(74.5, d)).toBe(0.5);
    expect(carScale(74, d)).toBe(0); // below half: one car
    const out = new Float64Array(8);
    expect(carDistances(50, 100, d, out)).toBe(4);
    expect(carLengthOn(100, d)).toBeCloseTo((36.5 * 100) / 149, 12);
    expect(out[0] + carLengthOn(100, d) / 2).toBeCloseTo(100, 9); // the shrunk train spans the path exactly
    expect(out[3] - carLengthOn(100, d) / 2).toBeCloseTo(0, 9);
    expect(carDistances(30, 60, d, out)).toBe(1);
    expect(out[0]).toBe(30);
    expect(carLengthOn(60, d)).toBe(36.5);
  });

  it('a train passes through a dense zig-zag with no stop near: no cusp, the midpoint moves exactly with the model', () => {
    const g = makePath(zigzag());
    const stops = [{ arr: 0, dep: 0, dist: 0 }, { arr: 600, dep: 600, dist: g.length }];
    const cusps = reversals(g.folds, stops.map((s) => s.dist));
    expect(cusps.length).toBe(0);
    const L = trainLength(dimsFor('rail', 'IC')); // 219 m
    const p = { drawDist: 0, legLo: 0, legHi: 0 };
    const step = 0.5;
    let prev = -Infinity;
    let maxStep = 0;
    for (let d = L / 2; d <= g.length - L / 2; d += step) {
      placeOnPath(d, 0, cusps, stops, g.length, L, p);
      expect(p.drawDist).toBeGreaterThan(prev);
      if (prev > -Infinity) maxStep = Math.max(maxStep, p.drawDist - prev);
      prev = p.drawDist;
    }
    expect(maxStep).toBeCloseTo(step, 9);
  });

  it('dimsFor separates long-distance and regional', () => {
    expect(dimsFor('rail', 'IC')).toEqual({ cars: 8, carLength: 26.5, gap: 1 });
    expect(dimsFor('rail', 'S')).toEqual({ cars: 4, carLength: 18.5, gap: 1 });
    expect(dimsFor('bus', 'B')).toEqual({ cars: 1, carLength: 12, gap: 1 });
  });
});
