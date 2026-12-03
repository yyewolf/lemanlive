import { describe, expect, it } from 'vitest';
import { carDistances, carLengthOn, carScale, dimsFor, drawDistance, legAt, placeOnPath, trainLength } from './chain';
import { makePath, reversals, type Reversals } from './path';
import { CarScene } from './vehicles';
import type { Vehicle } from './live';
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
    expect(cusps.at.length).toBe(0);
    const L = trainLength(dimsFor('rail', 'IC')); // 219 m
    const p = { drawDist: 0, legLo: 0, legHi: 0 };
    const step = 0.5;
    let prev = -Infinity;
    let maxStep = 0;
    for (let d = L / 2; d <= g.length - L / 2; d += step) {
      placeOnPath(d, 0, cusps, stops, g.length, L, p, new Uint8Array(4));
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

  describe('reversal at its stop', () => {
    const L = trainLength(dimsFor('rail', 'IC')); // 219 m
    const p = { drawDist: 0, legLo: 0, legHi: 0 };
    // out 1000 m, back 1000 m; the cusp at 1000
    const run = (rev: Reversals, stops: { arr: number; dep: number; dist: number }[], model: (t: number) => number, t0: number, t1: number) => {
      const out: { t: number; mid: number }[] = [];
      for (let t = t0; t <= t1 + 1e-9; t += 0.25) out.push({ t, mid: placeOnPath(model(t), t, rev, stops, 2000, L, p, new Uint8Array(4)).drawDist });
      return out;
    };

    it('with its stop 15 m beyond the cusp: continuous until the departure, switches exactly then, continuous after', () => {
      const stops = [{ arr: 0, dep: 0, dist: 0 }, { arr: 100, dep: 130, dist: 1015 }, { arr: 230, dep: 230, dist: 2000 }];
      const rev = reversals(Float64Array.of(1000), stops.map((s) => s.dist));
      expect(rev).toEqual({ at: Float64Array.of(1000), stop: Int32Array.of(1) });
      // 10.15 m/s in, dwell 100..130, 9.85 m/s out
      const model = (t: number) => (t <= 100 ? t * 10.15 : t <= 130 ? 1015 : 1015 + (t - 130) * 9.85);
      const samples = run(rev, stops, model, 60, 200);
      let jumps = 0;
      for (let k = 1; k < samples.length; k++) {
        const step = Math.abs(samples[k].mid - samples[k - 1].mid);
        if (step > 10.15 * 0.25 + 1e-6) {
          jumps++;
          expect(samples[k].t).toBe(130); // at the departure, not before
          expect(samples[k - 1].mid).toBeCloseTo(1000 - L / 2, 9);
          expect(samples[k].mid).toBeCloseTo(1000 + L / 2, 9);
        }
      }
      expect(jumps).toBe(1);
      // passing the cusp on the way to the stop does not move the train off its incoming clamp
      expect(placeOnPath(1008, 99, rev, stops, 2000, L, p, new Uint8Array(4)).drawDist).toBeCloseTo(1000 - L / 2, 9);
    });

    it('with its stop exactly on the cusp: holds until the departure, then the outgoing leg', () => {
      const stops = [{ arr: 0, dep: 0, dist: 0 }, { arr: 100, dep: 130, dist: 1000 }, { arr: 230, dep: 230, dist: 2000 }];
      const rev = reversals(Float64Array.of(1000), stops.map((s) => s.dist));
      expect(placeOnPath(1000, 129.9, rev, stops, 2000, L, p, new Uint8Array(4))).toEqual({ drawDist: 1000 - L / 2, legLo: 0, legHi: 1000 });
      expect(placeOnPath(1000, 130, rev, stops, 2000, L, p, new Uint8Array(4))).toEqual({ drawDist: 1000 + L / 2, legLo: 1000, legHi: 2000 });
      expect(placeOnPath(1300, 160, rev, stops, 2000, L, p, new Uint8Array(4)).drawDist).toBe(1300);
    });

    it('stop distances rounded to whole metres (up to 0.5 m off the cusp) change nothing: hold, then switch at the departure', () => {
      const stops = [{ arr: 0, dep: 0, dist: 0 }, { arr: 100, dep: 130, dist: 1000 }, { arr: 230, dep: 230, dist: 2000 }];
      for (const cusp of [1000.4, 999.6, 1000.5, 999.5]) {
        const rev = reversals(Float64Array.of(cusp), stops.map((s) => s.dist));
        expect(rev.stop, `cusp ${cusp}`).toEqual(Int32Array.of(1));
        const before = placeOnPath(1000, 129.9, rev, stops, 2000, L, p, new Uint8Array(4));
        expect(before.drawDist, `before ${cusp}`).toBeCloseTo(cusp - L / 2, 9);
        expect(before.legHi).toBe(cusp);
        const after = placeOnPath(1000, 130, rev, stops, 2000, L, p, new Uint8Array(4));
        expect(after.drawDist, `after ${cusp}`).toBeCloseTo(cusp + L / 2, 9);
        expect(after.legLo).toBe(cusp);
      }
    });

    it('an outgoing leg shorter than the train: a jump smaller than L, the train straddles the fold, nothing NaN', () => {
      const M = 111195.0802;
      const xy: [number, number][] = [];
      for (let y = 0; y <= 1000; y++) xy.push([6, 46 + y / M]);
      for (let y = 999; y >= 900; y--) xy.push([6, 46 + y / M]);
      const g = makePath(xy);
      const stops = [{ arr: 0, dep: 0, dist: 0 }, { arr: 100, dep: 130, dist: 1000 }, { arr: 160, dep: 160, dist: g.length }];
      const rev = reversals(g.folds, stops.map((s) => s.dist));
      expect(rev.at.length).toBe(1);
      const before = placeOnPath(1000, 129.9, rev, stops, g.length, L, { drawDist: 0, legLo: 0, legHi: 0 }, new Uint8Array(4)).drawDist;
      const after = placeOnPath(1000, 130, rev, stops, g.length, L, { drawDist: 0, legLo: 0, legHi: 0 }, new Uint8Array(4));
      expect(before).toBeCloseTo(1000 - L / 2, 6);
      expect(after.drawDist).toBeCloseTo(g.length - L / 2, 6); // the whole path clamps it: 990.5
      expect(after.drawDist - before).toBeLessThan(L);
      expect(after.drawDist - before).toBeCloseTo(100, 6);
      const scene = new CarScene();
      const v = { id: 'r', mode: 'rail', rgb: [235, 0, 0], alpha: 1, dims: dimsFor('rail', 'IC'), geom: g, ...after } as unknown as Vehicle;
      scene.fill([v]);
      const cars = scene.buffers.flatMap((b) => Array.from({ length: b.count }, (_, i) => b.positions[i * 3 + 1]));
      expect(cars).toHaveLength(8);
      expect(cars.every(Number.isFinite)).toBe(true);
      // cars on both sides of the fold: some ahead of 1000 along the path sit back south of the turn
      const ahead = after.drawDist + L / 2; // 1100 along the path: beyond the fold
      expect(ahead).toBeGreaterThan(1000);
      expect(after.drawDist - L / 2).toBeLessThan(1000);
    });
  });
});
