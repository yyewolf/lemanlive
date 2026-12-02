import { describe, expect, it } from 'vitest';
import { carDistances, dimsFor, drawDistance, legAt } from './chain';

describe('chain', () => {
  it('clamps the midpoint so no car overshoots', () => {
    expect(drawDistance(1000, 0, 1000, 150)).toBe(925);
    expect(drawDistance(0, 0, 1000, 150)).toBe(75);
    expect(drawDistance(500, 0, 1000, 150)).toBe(500);
    expect(drawDistance(30, 0, 60, 150)).toBe(30);
    const out = new Float64Array(8);
    const n = carDistances(925, 0, 1000, { cars: 4, carLength: 36.5, gap: 1 }, out); // L = 149
    expect(n).toBe(4);
    expect([...out.slice(0, 4)]).toEqual([981.25, 943.75, 906.25, 868.75]);
    carDistances(30, 0, 60, { cars: 4, carLength: 36.5, gap: 1 }, out); // leg 60 m: cars shrink to fit
    expect(out[0]).toBeLessThanOrEqual(60);
    expect(out[3]).toBeGreaterThanOrEqual(0);
  });

  it('legAt switches at the cusp only when leaving', () => {
    const c = Float64Array.of(500);
    expect(legAt(c, 900, 500, false)).toEqual([0, 500]);
    expect(legAt(c, 900, 500, true)).toEqual([500, 900]);
    expect(legAt(new Float64Array(0), 900, 10, false)).toEqual([0, 900]);
  });

  it('dimsFor separates long-distance and regional', () => {
    expect(dimsFor('rail', 'IC')).toEqual({ cars: 8, carLength: 26.5, gap: 1 });
    expect(dimsFor('rail', 'S')).toEqual({ cars: 4, carLength: 18.5, gap: 1 });
    expect(dimsFor('bus', 'B')).toEqual({ cars: 1, carLength: 12, gap: 1 });
  });
});
