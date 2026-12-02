import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { distanceAt, effective, type Timing } from './position';

type Vector = { name: string; stops: Timing[]; now: number; dist: number; ok: boolean };

const vectors: Vector[] = JSON.parse(
  readFileSync(new URL('../../../testdata/position_vectors.json', import.meta.url), 'utf8'),
);

describe('distanceAt', () => {
  for (const v of vectors) {
    it(v.name, () => {
      const got = distanceAt(v.stops, v.now);
      expect(got.ok).toBe(v.ok);
      expect(Math.abs(got.dist - v.dist)).toBeLessThanOrEqual(0.01);
    });
  }

  it('returns 0, false for no stops', () => {
    expect(distanceAt([], 10)).toEqual({ dist: 0, ok: false });
  });
});

describe('effective', () => {
  const sched: Timing[] = [
    { arr: 0, dep: 60, dist: 0 },
    { arr: 160, dep: 190, dist: 1000 },
    { arr: 290, dep: 290, dist: 3000 },
  ];

  it('arrival delay raises departure, following stop unchanged', () => {
    const got = effective(sched, [[0, 0], [120, 0], [0, 0]]);
    expect(got[1].arr).toBe(280);
    expect(got[1].dep).toBe(280);
    expect(got[2].arr).toBe(290);
  });

  it('departure delay forces following stop to clamp', () => {
    const got = effective(sched, [[0, 0], [0, 200], [0, 0]]);
    expect(got[1].dep).toBe(390);
    expect(got[2].arr).toBe(390);
  });

  it('zero, missing or wrong-length delays return the input unchanged', () => {
    expect(effective(sched, [[0, 0], [0, 0], [0, 0]])).toEqual(sched);
    expect(effective(sched, undefined)).toEqual(sched);
    expect(effective(sched, [[5, 5]])).toEqual(sched);
  });
});
