import { describe, expect, it } from 'vitest';
import { makePath } from './path';
import { Rail } from './rail';
import { BALLAST_DROP, BALLAST_RGB, gaugeFor, RAIL_RGB, METRE_GAUGE, RAIL_H, RAIL_HEAD_W, SHOULDER_DROP, SLEEPER_H, SLEEPER_SPACING, sleeperMesh, STANDARD_GAUGE, Track, TRACK_REACH_M } from './track';

const M_PER_DEG = 111195.0802;
const LAT = 46;
/** A path running east from 6° E along 46° N: x is metres east. */
const east = (m: number) => makePath([[6, LAT], [6 + m / (M_PER_DEG * Math.cos((LAT * Math.PI) / 180)), LAT]]);
const flat = (z: number) => () => z;
const northOf = (lat: number) => (lat - LAT) * M_PER_DEG;

describe('Track', () => {
  const rail = new Rail(east(3000), undefined, 600).use(flat(450), 1);

  it('lays shoulders, ballast and two rails a gauge apart, fading out beyond the train', () => {
    const t = new Track();
    t.add(rail, 'rail', 1000, 1200, 1, flat(450));
    expect([t.shoulder.count, t.ballast.count, t.rails.count]).toEqual([1, 1, 2]);
    const n = t.ballast.vertices;
    expect(t.rails.vertices).toBe(2 * n);
    const mid = Math.floor(n / 2);
    expect(t.rails.positions[mid * 3 + 2]).toBeCloseTo(450, 6); // the rails' tops are the rail height
    expect(t.ballast.positions[mid * 3 + 2]).toBeCloseTo(450 - BALLAST_DROP, 6);
    expect(t.shoulder.positions[mid * 3 + 2]).toBeCloseTo(450 - SHOULDER_DROP, 6);
    // the left rail north of the centre line, the right one south, a gauge plus a rail head apart
    const left = northOf(t.rails.positions[mid * 3 + 1]);
    const right = northOf(t.rails.positions[(n + mid) * 3 + 1]);
    expect(left - right).toBeCloseTo(STANDARD_GAUGE + RAIL_HEAD_W, 3);
    expect(t.ballast.colors[3]).toBe(0);
    expect(t.ballast.colors[(n - 1) * 4 + 3]).toBe(0);
    expect(t.ballast.colors[mid * 4 + 3]).toBe(255);
    expect(t.ballast.positions[0]).toBeCloseTo(6 + (1000 - TRACK_REACH_M) / (M_PER_DEG * Math.cos((LAT * Math.PI) / 180)), 6);
    t.clear();
    expect([t.ballast.count, t.rails.count, t.sleepers.count]).toEqual([0, 0, 0]);
  });

  it('is widened with the cars, and narrower for metre gauge', () => {
    const t = new Track();
    t.add(rail, 'tram', 1000, 1100, 1, flat(450), 2);
    const n = t.ballast.vertices;
    const mid = Math.floor(n / 2);
    const apart = northOf(t.rails.positions[mid * 3 + 1]) - northOf(t.rails.positions[(n + mid) * 3 + 1]);
    expect(apart).toBeCloseTo((METRE_GAUGE + RAIL_HEAD_W) * 2, 3);
    expect(gaugeFor('tram')).toBe(METRE_GAUGE);
    expect(gaugeFor('metro')).toBe(STANDARD_GAUGE);
  });

  it('draws sleepers only when asked, at fixed places along the path, under the rails', () => {
    const t = new Track();
    t.add(rail, 'rail', 1000, 1200, 1, flat(450));
    expect(t.sleepers.count).toBe(0);
    // a window 30 m around the train's middle (1100 m east)
    const lon = 6 + 1100 / (M_PER_DEG * Math.cos((LAT * Math.PI) / 180));
    t.add(rail, 'rail', 1000, 1200, 1, flat(450), 1, { lon, lat: LAT, radius: 30 });
    const s = t.sleepers;
    expect(s.count).toBeGreaterThan(Math.floor(60 / SLEEPER_SPACING) - 2);
    expect(s.count).toBeLessThan(Math.ceil(60 / SLEEPER_SPACING) + 2);
    expect(s.positions[2]).toBeCloseTo(450 - RAIL_H - SLEEPER_H, 6);
    expect(s.orientations[1]).toBeCloseTo(-90, 3); // the path runs east
    // the same sleepers for a train a little further on
    const first = s.positions[0];
    t.clear();
    t.add(rail, 'rail', 1003.7, 1203.7, 1, flat(450), 1, { lon, lat: LAT, radius: 30 });
    expect(t.sleepers.positions[0]).toBe(first);
  });

  it('keeps its inner vertices at fixed places along the path, so the grain of the materials stays put', () => {
    const t = new Track();
    const lonAt = (m: number) => 6 + m / (M_PER_DEG * Math.cos((LAT * Math.PI) / 180));
    t.add(rail, 'rail', 1001.3, 1201.3, 1, flat(450));
    const a = Array.from(t.ballast.positions.subarray(3, 9));
    expect(t.ballast.positions[0]).toBeCloseTo(lonAt(1001.3 - TRACK_REACH_M), 7);
    t.clear();
    t.add(rail, 'rail', 1002.9, 1202.9, 1, flat(450));
    expect(Array.from(t.ballast.positions.subarray(3, 9))).toEqual(a);
    expect(t.ballast.positions[3]).toBeCloseTo(lonAt(755), 7);
  });

  it('dims the flat parts with the light, not the sleepers', () => {
    const t = new Track();
    t.setLight(0.5);
    t.add(rail, 'rail', 1000, 1200, 1, flat(450));
    expect(t.ballast.colors[0]).toBe(Math.round(BALLAST_RGB[0] * 0.5));
    expect(t.rails.colors[0]).toBe(Math.round(RAIL_RGB[0] * 0.5));
  });

  it('is faint under the ground', () => {
    const t = new Track();
    t.add(rail, 'rail', 1000, 1200, 1, flat(500)); // the ground 50 m above the rail
    const mid = Math.floor(t.ballast.vertices / 2);
    expect(t.ballast.colors[mid * 4 + 3]).toBe(Math.round(255 * 0.3));
  });
});

describe('sleeperMesh', () => {
  it('is a closed box: 6 faces of 2 triangles', () => {
    const m = sleeperMesh();
    expect(m.indices.length).toBe(36);
    expect(Math.max(...m.positions.filter((_, i) => i % 3 === 2))).toBeCloseTo(SLEEPER_H, 6);
  });
});
