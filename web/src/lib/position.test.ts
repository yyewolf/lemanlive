import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { distanceAt, effective, motion, profileOf, type Profile, type Timing } from './position';

type Vector = { name: string; stops: Timing[]; now: number; accel: number; dist: number; ok: boolean };

const vectors: Vector[] = JSON.parse(
  readFileSync(new URL('../../../testdata/position_vectors.json', import.meta.url), 'utf8'),
);

describe('distanceAt', () => {
  for (const v of vectors) {
    it(v.name, () => {
      const got = distanceAt(v.stops, v.now, v.accel);
      expect(got.ok).toBe(v.ok);
      expect(Math.abs(got.dist - v.dist)).toBeLessThanOrEqual(0.01);
    });
  }

  it('returns 0, false for no stops', () => {
    expect(distanceAt([], 10, 1)).toEqual({ dist: 0, ok: false });
  });
});

describe('whole-metre stop distances', () => {
  it('move the interpolated distance by at most 0.5 m, at every time', () => {
    const exact: Timing[] = [
      { arr: 0, dep: 60, dist: 0.4 },
      { arr: 160, dep: 190, dist: 1000.5 },
      { arr: 290, dep: 300, dist: 3000.49 },
      { arr: 400, dep: 400, dist: 4999.6 },
    ];
    const rounded = exact.map((s) => ({ ...s, dist: Math.round(s.dist) }));
    expect(rounded.map((s) => s.dist)).toEqual([0, 1001, 3000, 5000]);
    let worst = 0;
    for (let t = 60; t <= 400; t += 0.5) {
      const a = distanceAt(exact, t, 1);
      const b = distanceAt(rounded, t, 1);
      expect(b.ok).toBe(a.ok);
      worst = Math.max(worst, Math.abs(a.dist - b.dist));
    }
    expect(worst).toBeLessThanOrEqual(0.5);
    expect(worst).toBeGreaterThan(0.4); // the bound is reached at the stops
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

type MotionVector = { name: string; profile: Profile; stops: Timing[]; want: Timing[] };

const motionVectors: MotionVector[] = JSON.parse(
  readFileSync(new URL('../../../testdata/motion_vectors.json', import.meta.url), 'utf8'),
);

describe('motion', () => {
  for (const v of motionVectors) {
    it(v.name, () => {
      const got = motion(v.stops, v.profile);
      expect(got.length).toBe(v.want.length);
      got.forEach((g, i) => {
        expect(g.arr).toBeCloseTo(v.want[i].arr, 6);
        expect(g.dep).toBeCloseTo(v.want[i].dep, 6);
        expect(g.dist).toBe(v.want[i].dist);
      });
    });
  }

  it('does not change its input', () => {
    const stops: Timing[] = [
      { arr: 0, dep: 0, dist: 0 },
      { arr: 60, dep: 60, dist: 400 },
      { arr: 60, dep: 60, dist: 800 },
      { arr: 180, dep: 180, dist: 1200 },
    ];
    const before = JSON.stringify(stops);
    motion(stops, profileOf('bus'));
    expect(JSON.stringify(stops)).toBe(before);
  });

  it('never jumps: a minute-rounded bus trip stays under top speed at every moment', () => {
    const p = profileOf('bus');
    const dists = [0, 350, 800, 1100, 1900, 2300, 2600];
    const times = [0, 60, 60, 120, 240, 240, 300];
    const run = motion(dists.map((dist, i) => ({ arr: times[i], dep: times[i], dist })), p);
    expect(run[0].dep).toBe(0);
    expect(run[run.length - 1].arr).toBe(300);
    let prev = distanceAt(run, 0, p.accel).dist;
    for (let t = 0.5; t <= 300; t += 0.5) {
      const at = distanceAt(run, t, p.accel);
      expect(at.ok).toBe(true);
      expect(at.dist).toBeGreaterThanOrEqual(prev - 1e-9);
      expect(at.dist - prev).toBeLessThanOrEqual(p.maxSpeed * 0.5 + 1e-6);
      prev = at.dist;
    }
  });
});
