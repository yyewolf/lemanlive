import { describe, expect, it } from 'vitest';
import { chordBearing, foldCandidates, makePath, reversals } from './path';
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
    expect(reversals(g.folds, [0, g.length]).at.length).toBe(0);
  });

  it('an out-and-back of 1 m segments folds once, at the far end; it is a reversal only with a stop within 30 m', () => {
    const xy: [number, number][] = [];
    for (let y = 0; y <= 500; y++) xy.push([0, y]);
    for (let y = 499; y >= 200; y--) xy.push([0, y]);
    const g = makePath(pts(xy));
    expect(g.folds.length).toBe(1);
    expect(g.folds[0]).toBeCloseTo(500, 3);
    expect(reversals(g.folds, [0, 500, g.length])).toEqual({ at: Float64Array.of(g.folds[0]), stop: Int32Array.of(1) });
    expect(reversals(g.folds, [0, 529.9, g.length]).stop).toEqual(Int32Array.of(1));
    expect(reversals(g.folds, [0, 485, 505, g.length]).stop).toEqual(Int32Array.of(2)); // the nearest stop justifies it
    expect(reversals(g.folds, [0, 531, g.length]).at.length).toBe(0); // a fold with no stop near is not a reversal
    // Whole-metre stop distances (server rounding, at most 0.5 m): only a stop within 0.5 m of the 30 m limit can
    // be classified differently; the rounded distance is what the client sees.
    const f = g.folds[0];
    expect(reversals(g.folds, [0, Math.round(f + 30.4), g.length]).at.length).toBe(1); // 30.4 m away -> 30 or 31 m
    expect(Math.abs(Math.round(f + 30.4) - (f + 30.4))).toBeLessThanOrEqual(0.5);
    expect(reversals(g.folds, [0, Math.round(f + 30.6), g.length]).at.length).toBe(0);
    expect(reversals(g.folds, [0, 530, g.length]).stop).toEqual(Int32Array.of(1)); // 30 m +- 0.5 m of rounding
  });

  it('sideways joins of 15, 18, 25 and 35 m at a stop are no reversal; a 2 m jog neither', () => {
    for (const depth of [2, 15, 18, 25, 35]) {
      const g = makePath(eastWithJoin(depth));
      expect(g.folds.length, `${depth} m`).toBe(0);
      expect(reversals(g.folds, [0, 500 + depth, g.length]).at.length, `${depth} m`).toBe(0);
    }
    expect(foldCandidates(eastWithJoin(18)).length).toBe(1); // the 20 m test alone would take 16-20 m joins
    expect(makePath(eastWithJoin(45)).folds.length).toBe(1); // deeper than about 39.5 m it is a fold
  });

  it('a genuine out-and-back of 200 m reverses once; so does one 25 m from the path end', () => {
    const outAndBack = (out: number, back: number) => {
      const xy: [number, number][] = [];
      for (let y = 0; y <= out; y++) xy.push([0, y]);
      for (let y = out - 1; y >= out - back; y--) xy.push([0, y]);
      return makePath(pts(xy));
    };
    const g = outAndBack(200, 200);
    expect(Array.from(g.folds)).toEqual([expect.closeTo(200, 3)]);
    expect(reversals(g.folds, [0, 200, 400]).at.length).toBe(1);
    const end = outAndBack(500, 25); // 25 m of path after the turn: too short for the long window, the fallback holds
    expect(Array.from(end.folds)).toEqual([expect.closeTo(500, 3)]);
    expect(reversals(end.folds, [0, 500, 525]).at.length).toBe(1);
    expect(outAndBack(500, 8).folds.length).toBe(0); // under 10 m after the turn: not enough to tell
  });

  it('the linear fold scan finds exactly what the binary-search scan found, on random paths', () => {
    let seed = 42;
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    let withFolds = 0;
    for (let k = 0; k < 90; k++) {
      const xy: [number, number][] = [[0, 0]];
      let h = rand() * 360;
      const kind = k % 3; // wandering with fold-backs; short (< 40 m); an exact retrace of itself
      const n = kind === 1 ? 5 + Math.floor(rand() * 10) : 400;
      for (let i = 0; i < n; i++) {
        h += rand() < 0.04 ? 150 + rand() * 60 : (rand() - 0.5) * 40; // mostly wandering, sometimes folding back
        const step = rand() < 0.05 ? 0 : kind === 1 ? 0.5 + rand() * 2.5 : 0.5 + rand() * 4; // with repeated points
        const [x, y] = xy[xy.length - 1];
        xy.push([x + step * Math.sin((h * Math.PI) / 180), y + step * Math.cos((h * Math.PI) / 180)]);
      }
      if (kind === 2) xy.push(...xy.slice(0, -1).reverse()); // back along exactly the same points
      const p = pts(xy);
      const got = foldCandidates(p);
      if (got.length) withFolds++;
      expect(Array.from(got)).toEqual(Array.from(oldFoldScan(p)));
    }
    expect(withFolds).toBeGreaterThan(20); // the comparison covers paths that do fold, not only ones that never do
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


// The fold scan as it was before it became linear (binary search per window end), kept to compare against.
function oldFoldScan(points: [number, number][]): Float64Array {
  const R = 6371008.8;
  const RAD = Math.PI / 180;
  const hav = (a: [number, number], b: [number, number]) => {
    const dLat = (b[1] - a[1]) * RAD;
    const dLon = (b[0] - a[0]) * RAD;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  };
  const brg = (a: [number, number], b: [number, number]) => {
    const dLon = (b[0] - a[0]) * RAD;
    const y = Math.sin(dLon) * Math.cos(b[1] * RAD);
    const x = Math.cos(a[1] * RAD) * Math.sin(b[1] * RAD) - Math.sin(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.cos(dLon);
    return (Math.atan2(y, x) / RAD + 360) % 360;
  };
  const n = points.length;
  const cum = new Float64Array(n);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + hav(points[i - 1], points[i]);
  const bearings = new Float64Array(Math.max(n - 1, 0));
  let first = -1;
  for (let i = 0; i < n - 1; i++) if (cum[i + 1] > cum[i]) { first = i; break; }
  let heading = first >= 0 ? brg(points[first], points[first + 1]) : 0;
  for (let i = 0; i < n - 1; i++) {
    if (cum[i + 1] > cum[i]) heading = brg(points[i], points[i + 1]);
    bearings[i] = heading;
  }
  const at = (d: number): [number, number] => {
    const x = Math.min(Math.max(d, 0), cum[n - 1]);
    let lo = 0;
    let hi = n - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (cum[mid] <= x) lo = mid;
      else hi = mid - 1;
    }
    const seg = cum[lo + 1] - cum[lo];
    const f = seg > 0 ? (x - cum[lo]) / seg : 0;
    return [points[lo][0] + f * (points[lo + 1][0] - points[lo][0]), points[lo][1] + f * (points[lo + 1][1] - points[lo][1])];
  };
  const turn = (a: number, b: number) => Math.abs(((b - a + 540) % 360) - 180);
  const out: number[] = [];
  let best = -1;
  let bestTurn = -1;
  let lastHit = -Infinity;
  const flush = () => {
    if (best >= 0) out.push(cum[best]);
    best = -1;
    bestTurn = -1;
  };
  for (let i = 1; i < n - 1; i++) {
    const d = cum[i];
    if (d <= 0 || d >= cum[n - 1] || cum[i + 1] === d) continue;
    const back = at(d - 20);
    const ahead = at(d + 20);
    const v = points[i];
    if ((back[0] === v[0] && back[1] === v[1]) || (ahead[0] === v[0] && ahead[1] === v[1])) continue;
    if (turn(brg(back, v), brg(v, ahead)) <= 150) continue;
    if (d - lastHit > 20) flush();
    lastHit = d;
    const local = turn(bearings[i - 1], bearings[i]);
    if (local > bestTurn) {
      best = i;
      bestTurn = local;
    }
  }
  flush();
  return Float64Array.from(out);
}
