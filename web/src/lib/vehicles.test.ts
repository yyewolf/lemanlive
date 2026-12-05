import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Vehicle } from './live';
import { makePath } from './path';
import { dimsFor, placeOnPath, trainLength } from './chain';
import { pickNearest } from './pick';
import { vehicleColor } from './palette';
import { bodyHalfWidthPx, CarScene, gradeFor, CONSTANT_PIXEL_INJECT, fillCandidates, forgetLabelWidths, Headlights, Labels, metresPerPixel, resetLabelMeasure, ringRadiusPx, Vehicles, VehicleBuffers } from './vehicles';
import { kindFor, VARIANTS, type Kind } from './meshes';
import { eastWithJoin, pts } from './paths.fixture';
import { brightness } from './sun';
import { groundChanged, groundFrame } from './ground';

/** A map with just what Vehicles reads: a 1000 x 800 view centred on 6 E 46 N, flat and north up. */
const fakeMap = (extra: object = {}) => ({
  addControl: () => {},
  getCenter: () => ({ lng: 6, lat: 46 }),
  getBearing: () => 0,
  getPitch: () => 0,
  getCanvas: () => ({ clientWidth: 1000, clientHeight: 800 }),
  getTerrain: () => null,
  ...extra,
});

// the overlay records the layers it is given, so a test can read the props deck would receive
const given: { layers: { id: string; props: Record<string, unknown> }[] }[] = [];
vi.mock('@deck.gl/mapbox', () => ({
  MapboxOverlay: class {
    setProps(p: (typeof given)[number]) {
      given.push(p);
    }
  },
}));

function v(id: string, lon: number, bearing: number, alpha = 1): Vehicle {
  return { id, lon, lat: 46.2, bearing, mode: 'rail', rgb: [255, 0, 0], alpha } as Vehicle;
}

describe('VehicleBuffers', () => {
  const three = [v('a', 6.1, 90), v('b', 6.2, 0), v('c', 6.3, 180, 0.5)];

  it('reuses its arrays', () => {
    const b = new VehicleBuffers();
    b.fill(three, 1);
    const p = b.positions;
    b.fill(three, 1);
    expect(b.positions).toBe(p);
    expect(b.count).toBe(3);
    expect(b.ids).toEqual(['a', 'b', 'c']);
    expect(b.angles[0]).toBeCloseTo(-90, 3); // heading east
    expect(Array.from(b.positions.slice(3, 6))).toEqual([expect.closeTo(6.2, 5), expect.closeTo(46.2, 5), 0]);
    expect(Array.from(b.colors.slice(0, 4))).toEqual([255, 0, 0, 255]);
    expect(b.colors[11]).toBe(128);
  });

  it('writes the edge colour with each vehicle\'s alpha', () => {
    const b = new VehicleBuffers();
    b.edgeRgb = [20, 23, 28];
    b.fill(three, 1);
    expect(Array.from(b.edgeColors.slice(0, 4))).toEqual([20, 23, 28, 255]);
    expect(Array.from(b.edgeColors.slice(8, 12))).toEqual([20, 23, 28, 128]);
  });

  it('grows by doubling and keeps the data', () => {
    const b = new VehicleBuffers();
    const many = Array.from({ length: 700 }, (_, i) => v(`t${i}`, 6 + i / 1000, 45));
    b.fill(three, 1);
    const small = b.positions.length;
    b.fill(many, 1);
    expect(b.count).toBe(700);
    expect(b.positions.length).toBe(small * 4); // 256 -> 512 -> 1024 vehicles
    expect(b.ids[699]).toBe('t699');
    expect(b.angles[699]).toBeCloseTo(-45, 3);
  });
});

const M_PER_DEG = 111195.0802;

type Car = { variant: string; lon: number; lat: number; yaw: number; length: number; owner: number; color: number[] };
/** The cars of one kind as the scene wrote them: single, head, middles, tail (path order for one vehicle). */
function carsOf(scene: CarScene, kind: Kind): Car[] {
  const out: Car[] = [];
  for (const variant of VARIANTS) {
    const b = scene.get(kind, variant);
    for (let i = 0; i < b.count; i++) {
      out.push({
        variant, lon: b.positions[i * 3], lat: b.positions[i * 3 + 1], yaw: b.orientations[i * 3 + 1], length: b.lengths[i],
        owner: b.owner[i], color: Array.from(b.colors.slice(i * 4, i * 4 + 4)),
      });
    }
  }
  return out;
}
const fill = (vs: Vehicle[]) => {
  const scene = new CarScene();
  scene.fill(vs);
  return scene;
};

function train(points: [number, number][], mid: number, dims = { cars: 8, carLength: 26, gap: 1 }): Vehicle {
  const geom = makePath(points);
  return {
    id: 'ic', mode: 'rail', rgb: [235, 0, 0], alpha: 1, lon: 0, lat: 0, bearing: 0,
    dims, geom, drawDist: mid, legLo: 0, legHi: geom.length,
  } as Vehicle;
}

describe('CarScene', () => {
  const north: [number, number][] = [[6, 46], [6, 46 + 1000 / M_PER_DEG]];

  it('places each car at its own distance', () => {
    // 8 cars of 26 m and 7 gaps of 1 m = 215 m: the first car's centre is 215 / 2 - 26 / 2 = 94.5 m ahead of the midpoint
    const cars = carsOf(fill([train(north, 500)]), 'railcar');
    expect(cars).toHaveLength(8);
    expect(cars[0].lat).toBeCloseTo(46 + (500 + 94.5) / M_PER_DEG, 7);
    expect(cars[1].lat).toBeCloseTo(46 + (500 + 94.5 - 27) / M_PER_DEG, 7);
    expect(cars[0].length).toBe(26);
    expect(cars[1].yaw).toBeCloseTo(0, 6); // heading north: yaw 0
    expect(cars.map((c) => c.owner)).toEqual(Array(8).fill(0));
  });

  it('sorts cars by kind in one pass, every car in its vehicle\'s own colour', () => {
    const bus = { ...train(north, 500, { cars: 1, carLength: 12, gap: 1 }), id: 'b', mode: 'bus', rgb: [10, 20, 30] } as Vehicle;
    const scene = fill([train(north, 500), bus]);
    const buses = carsOf(scene, 'bus');
    expect(buses).toHaveLength(1);
    expect(buses[0].owner).toBe(1);
    expect(buses[0].color).toEqual([10, 20, 30, 255]);
    for (const c of carsOf(scene, 'railcar')) expect(c.color).toEqual([235, 0, 0, 255]);
    expect(carsOf(scene, 'railcar')).toHaveLength(8);
    expect(scene.buffers.reduce((n, b) => n + b.count, 0)).toBe(9);
  });

  it('reuses its buffers between frames and grows them by doubling', () => {
    const scene = new CarScene();
    scene.fill([train(north, 500)]);
    const mid = scene.get('railcar', 'middle');
    const arrays = mid.positions;
    scene.fill([train(north, 500)]);
    expect(mid.positions).toBe(arrays);
    expect(mid.positions.length).toBe(64 * 3);
    scene.fill(Array.from({ length: 20 }, () => train(north, 500))); // 120 middle cars
    expect(mid.count).toBe(120);
    expect(mid.positions.length).toBe(128 * 3);
  });

  it('heads east along an eastbound path', () => {
    const east: [number, number][] = [[6, 46], [6 + 1000 / (M_PER_DEG * Math.cos((46 * Math.PI) / 180)), 46]];
    expect(carsOf(fill([train(east, 500)]), 'railcar')[1].yaw).toBeCloseTo(-90, 3);
  });

  it('bends through a curve: cars lie on the arc, nose to tail', () => {
    // quarter circle of radius 150 m, from heading north to heading east; a regional train (4 cars of 18.5 m)
    const R = 150;
    const cx = 6;
    const cy = 46;
    const kx = M_PER_DEG * Math.cos((46 * Math.PI) / 180);
    const pts: [number, number][] = [];
    for (let i = 0; i <= 90; i++) {
      const a = (i * Math.PI) / 180; // swept clockwise around a centre R east of the start
      pts.push([cx + (R - R * Math.cos(a)) / kx, cy + (R * Math.sin(a)) / M_PER_DEG]);
    }
    const dims = dimsFor('rail', 'S');
    const pitch = dims.carLength + dims.gap; // 19.5 m between car centres along the arc
    const cars = carsOf(fill([train(pts, (Math.PI / 2) * R * 0.5, dims)]), 'railcar');
    expect(cars).toHaveLength(4);
    const centre = [cx + R / kx, cy]; // circle centre: east of the start
    for (let i = 0; i < 4; i++) {
      const { lon: x, lat: y } = cars[i];
      const r = Math.hypot((x - centre[0]) * kx, (y - centre[1]) * M_PER_DEG);
      expect(r).toBeLessThan(R + 0.01);
      expect(r).toBeGreaterThan(R - 0.4); // an 18.5 m chord sits 0.29 m inside the arc
      if (i > 0) {
        const gap = Math.hypot((cars[i - 1].lon - x) * kx, (cars[i - 1].lat - y) * M_PER_DEG);
        expect(gap).toBeGreaterThan(pitch - 0.06); // centres a car + gap apart along the arc; chord midpoints sit inside it
        expect(gap).toBeLessThan(pitch + 0.01);
      }
    }
    // the front car has turned further toward east than the rear car: yaw falls from 0 toward -90
    expect(cars[0].yaw).toBeLessThan(cars[3].yaw);
    expect(cars[0].yaw - cars[3].yaw).toBeCloseTo(-(3 * pitch * 180) / (Math.PI * R), 0);
  });
});

describe('Labels', () => {
  const lv = (id: string, line: string, mode: Vehicle['mode'] = 'rail') => ({ ...v(id, 6.1, 0), line, mode }) as Vehicle;
  const texts = (l: Labels) => l.data.map((x) => x.line);

  it('follows vehicles added, removed and replaced in a slot', () => {
    const l = new Labels();
    const a = lv('a', 'S1');
    const c = lv('c', '15', 'tram');
    expect(l.update([a, c], 14)).toBe(true);
    const v1 = l.version;
    expect(l.update([a, c], 14)).toBe(false); // nothing changed: same data, same version
    expect(l.version).toBe(v1);

    const b = lv('b', 'IC5');
    expect(l.update([a, b, c], 14)).toBe(true); // added after the first frame
    expect(texts(l)).toEqual(['S1', 'IC5', '15']);
    expect(l.version).toBeGreaterThan(v1);

    const d = lv('d', 'R3');
    expect(l.update([a, d, c], 14)).toBe(true); // b leaves, d takes its slot
    expect(texts(l)).toEqual(['S1', 'R3', '15']);

    const e = lv('e', 'TER'); // a reused Vehicle object that now carries another trip
    a.id = 'z';
    a.line = 'S2';
    expect(l.update([a, d, c], 14)).toBe(true);
    expect(texts(l)).toEqual(['S2', 'R3', '15']);
    expect(e.line).toBe('TER');
  });

  it('hides bus labels below zoom 13 and shows them from 13', () => {
    const l = new Labels();
    const vs = [lv('a', 'S1'), lv('b', '3', 'bus'), lv('c', '15', 'tram')];
    l.update(vs, 12.9);
    expect(texts(l)).toEqual(['S1', '15']);
    l.update(vs, 13);
    expect(texts(l)).toEqual(['S1', '3', '15']);
  });
});

describe('fillCandidates', () => {
  it('skips faded vehicles, ranks by mode and reuses the output objects', () => {
    const w = (id: string, alpha: number, mode: 'rail' | 'bus') => ({ id, lon: 1, lat: 2, mode, alpha });
    const project = (lon: number, lat: number) => ({ x: lon, y: lat });
    const out: { id: string; x: number; y: number; rank: number }[] = [];
    const n = fillCandidates([w('a', 1, 'rail'), w('b', 0, 'bus'), w('c', 0.04, 'bus'), w('d', 0.5, 'bus')], project, out);
    expect(n).toBe(2);
    expect(out.slice(0, n)).toEqual([
      { id: 'a', x: 1, y: 2, rank: 0 },
      { id: 'd', x: 1, y: 2, rank: 6 },
    ]);
    const first = out[0];
    fillCandidates([w('e', 1, 'rail')], project, out);
    expect(out[0]).toBe(first);
    expect(out[0].id).toBe('e');
  });
});

describe('CarScene on relief', () => {
  const north: [number, number][] = [[6, 46], [6, 46 + 1000 / M_PER_DEG]];
  /** Ground at `height(metres north of 46°)`. */
  const relief = (height: (north: number) => number) =>
    groundFrame({
      getTerrain: () => ({ source: 'dem' }),
      queryTerrainElevation: (p: number[]) => height((p[1] - 46) * M_PER_DEG),
      getCameraTargetElevation: () => 0,
    } as never);
  afterEach(() => groundFrame({ getTerrain: () => null } as never));
  const tilted = (scene: CarScene, kind: Kind) => {
    const out: { z: number; grade: number; north: number }[] = [];
    for (const variant of VARIANTS) {
      const b = scene.get(kind, variant);
      for (let i = 0; i < b.count; i++)
        out.push({ z: b.positions[i * 3 + 2], grade: b.orientations[i * 3 + 2], north: (b.positions[i * 3 + 1] - 46) * M_PER_DEG });
    }
    return out;
  };

  it('tilts every car with the slope, nose up climbing, and sits it on the ground', () => {
    relief((n) => 400 + 0.1 * n); // 10 % up to the north
    const cars = tilted(fill([train(north, 500)]), 'railcar');
    expect(cars).toHaveLength(8);
    for (const c of cars) {
      expect(c.grade).toBeCloseTo((Math.atan(0.1) * 180) / Math.PI, 3);
      expect(c.z).toBeCloseTo(400 + 0.1 * c.north, 3);
    }
  });

  it('tilts nose down going down', () => {
    relief((n) => 400 - 0.05 * n);
    for (const c of tilted(fill([train(north, 500)]), 'railcar')) expect(c.grade).toBeCloseTo((Math.atan(-0.05) * 180) / Math.PI, 3);
  });

  it('lies level on flat ground and on a flat map', () => {
    relief(() => 375);
    for (const c of tilted(fill([train(north, 500)]), 'railcar')) {
      expect(c.grade).toBe(0);
      expect(c.z).toBe(375);
    }
    groundFrame({ getTerrain: () => null } as never);
    for (const c of tilted(fill([train(north, 500)]), 'railcar')) expect([c.grade, c.z]).toEqual([0, 0]);
  });

  it('keeps a bus on a crest out of the hill', () => {
    relief((n) => 500 - 0.2 * Math.abs(n - 500));
    const one = { ...train(north, 500, { cars: 1, carLength: 12, gap: 0 }), mode: 'bus' } as Vehicle;
    const [car] = tilted(fill([one]), kindFor('bus'));
    expect(car.grade).toBeCloseTo(0, 6);
    expect(car.z).toBeCloseTo(500, 6); // its ends are at 498.8: their mean would bury its middle
  });

  it('runs a train level on its rail under a crest, faint there, instead of riding over it', () => {
    relief((n) => 500 - 0.2 * Math.abs(n - 500));
    const scene = fill([train(north, 500, { cars: 1, carLength: 26, gap: 1 })]);
    const [car] = tilted(scene, 'railcar');
    expect(car.grade).toBeCloseTo(0, 6);
    expect(car.z).toBeLessThan(480); // cut through the hill
    expect(scene.get('railcar', 'single').colors[3]).toBe(Math.round(255 * 0.3));
  });

  it('smooths the bumps of the ground away under a train', () => {
    // a 2 m ripple every 100 m on a gentle 1 % climb: the cars follow the climb, not the ripple
    relief((n) => 400 + 0.01 * n + 2 * Math.sin((2 * Math.PI * n) / 100));
    for (const c of tilted(fill([train(north, 500)]), 'railcar')) expect(Math.abs(c.grade - (Math.atan(0.01) * 180) / Math.PI)).toBeLessThan(0.1);
  });

  it('hangs a cable car cabin level', () => {
    relief((n) => 400 + 0.5 * n);
    const cabin = { ...train(north, 500, { cars: 1, carLength: 8, gap: 0 }), mode: 'cablecar' } as Vehicle;
    const [c] = tilted(fill([cabin]), 'small');
    expect(c.grade).toBe(0);
    expect(c.z).toBeCloseTo(400 + 0.5 * c.north, 3);
  });

  it('runs a car through a tunnel straight between the portals, faint, and on a bridge level over the valley', () => {
    // a hill 400 m high between 200 and 800 m north, a valley 100 m deep around 900 m; everything else at 400 m
    relief((n) => 400 + (n > 200 && n < 800 ? 400 - Math.abs(n - 500) * (400 / 300) : 0) - (n > 850 && n < 950 ? 100 : 0));
    const long: [number, number][] = [[6, 46], [6, 46 + 1000 / M_PER_DEG]];
    const one = (mid: number, structs?: Vehicle['structs']) =>
      tilted(fill([{ ...train(long, mid, { cars: 1, carLength: 26, gap: 1 }), structs }]), 'railcar')[0];
    const S: Vehicle['structs'] = [[200, 800, 1], [840, 960, 2]];
    // without the structures its rail would rise into the hill (if well under its top)
    expect(one(500).z).toBeGreaterThan(500);
    const inside = one(500, S);
    expect(inside.z).toBeCloseTo(400, 3);
    expect(inside.grade).toBeCloseTo(0, 6);
    const scene = fill([{ ...train(long, 500, { cars: 1, carLength: 26, gap: 1 }), structs: S }]);
    expect(scene.get('railcar', 'single').colors[3]).toBe(Math.round(255 * 0.3)); // faint deep inside
    expect(one(900, S).z).toBeCloseTo(400, 3); // over the valley, not in it
    const out = fill([{ ...train(long, 100, { cars: 1, carLength: 26, gap: 1 }), structs: S }]);
    expect(out.get('railcar', 'single').colors[3]).toBe(255); // solid outside
  });

  it('puts the headlights on the nose of the car as drawn, in a tunnel too', () => {
    relief((n) => 400 + (n > 200 && n < 800 ? 300 : 0));
    const long: [number, number][] = [[6, 46], [6, 46 + 1000 / M_PER_DEG]];
    const scene = fill([{ ...train(long, 500, { cars: 1, carLength: 26, gap: 1 }), structs: [[150, 850, 1]] }]);
    const lamps = new Headlights();
    lamps.addCars(scene.get('railcar', 'single'));
    expect(lamps.count).toBe(2);
    expect(lamps.positions[2]).toBeCloseTo(401, 3); // the track at 400 under the hill, lamp 1 m up
    expect(lamps.colors[3]).toBe(Math.round(255 * 0.3));
  });

  it('gradeFor: degrees nose up, bounded, 0 without a run', () => {
    expect(gradeFor(10, 100)).toBeCloseTo(5.711, 3);
    expect(gradeFor(-10, 100)).toBeCloseTo(-5.711, 3);
    expect(gradeFor(100, 10)).toBe(30); // a bridge or a tunnel: the ground is not the track
    expect(gradeFor(5, 0)).toBe(0);
  });
});

describe('CarScene variants, fade and short paths', () => {
  const M = 111195.0802;
  const north: [number, number][] = [[6, 46], [6, 46 + 1000 / M]];

  it('uses head, middle x3, tail in path order for 5 cars, and single for one', () => {
    expect(carsOf(fill([train(north, 500, { cars: 5, carLength: 20, gap: 1 })]), 'railcar').map((c) => c.variant)).toEqual(['head', 'middle', 'middle', 'middle', 'tail']);
    const bus = { ...train(north, 500, { cars: 1, carLength: 12, gap: 1 }), mode: 'bus' } as Vehicle;
    expect(carsOf(fill([bus]), 'bus').map((c) => c.variant)).toEqual(['single']);
  });

  it('the front car is the head', () => {
    const scene = fill([train(north, 500, { cars: 5, carLength: 20, gap: 1 })]);
    expect(scene.get('railcar', 'middle').count).toBe(3);
    expect(scene.get('railcar', 'head').count).toBe(1);
    expect(scene.get('railcar', 'head').positions[1]).toBeCloseTo(46 + (500 + (5 * 20 + 4) / 2 - 10) / M, 7);
  });

  it('carries the vehicle alpha on every car (the windows are in the same mesh, so they fade with the body)', () => {
    const cars = carsOf(fill([{ ...train(north, 500), alpha: 0.5 } as Vehicle]), 'railcar');
    expect(cars).toHaveLength(8);
    for (const c of cars) expect(c.color[3]).toBe(128);
  });

  it('long-distance dims (26.5 m cars): first car centre from its own arithmetic', () => {
    const d = dimsFor('rail', 'IC');
    const full = d.cars * d.carLength + (d.cars - 1) * d.gap; // 219
    const cars = carsOf(fill([train(north, 500, d)]), 'railcar');
    expect(cars).toHaveLength(d.cars);
    expect(cars[0].lat).toBeCloseTo(46 + (500 + full / 2 - d.carLength / 2) / M, 7);
    expect(cars[0].length).toBeCloseTo(26.5, 5);
  });

  it('never shrinks cars for a short leg: a leg shorter than the train clamps to the whole path', () => {
    const L = trainLength({ cars: 8, carLength: 26, gap: 1 }); // 215
    const p = { drawDist: 0, legLo: 0, legHi: 0 };
    // a cusp at 560 with stops at 400 (start), 560 (the cusp) and 1000: the leg 400..560 is 160 m
    placeOnPath(500, 0, { at: Float64Array.of(560), stop: Int32Array.of(1) }, [{ arr: 0, dep: 0, dist: 400 }, { arr: 9, dep: 9, dist: 560 }, { arr: 99, dep: 99, dist: 1000 }], 1000, L, p, new Uint8Array(4));
    expect(p.legLo).toBe(400);
    expect(p.legHi).toBe(560);
    expect(p.drawDist).toBe(500); // inside [107.5, 892.5] of the path: not moved
    const cars = carsOf(fill([{ ...train(north, p.drawDist), legLo: p.legLo, legHi: p.legHi } as Vehicle]), 'railcar');
    expect(cars.map((c) => c.length)).toEqual(Array(8).fill(26));
  });

  it('a path shorter than the train shrinks the cars to fit, never below half; shorter still, one car of nominal length', () => {
    const d = { cars: 8, carLength: 26, gap: 1 }; // 215 m
    const path = (len: number): [number, number][] => [[6, 46], [6, 46 + len / M]];
    const shrunk = carsOf(fill([train(path(150), 75, d)]), 'railcar');
    expect(shrunk).toHaveLength(8);
    for (const c of shrunk) expect(c.length).toBeCloseTo((26 * 150) / 215, 4);
    expect(shrunk[0].length / 26).toBeGreaterThanOrEqual(0.5);
    const one = carsOf(fill([train(path(100), 50, d)]), 'railcar');
    expect(one).toHaveLength(1);
    expect(one[0].variant).toBe('single');
    expect(one[0].length).toBe(26);
    expect(one[0].lat).toBeCloseTo(46 + 50 / M, 7); // centred on the vehicle
  });

  it('a 15 m sideways join at a stop does not shrink a 219 m train, and nothing is NaN', () => {
    const g = makePath(eastWithJoin(15));
    const d = dimsFor('rail', 'IC');
    const stopAt = 515; // the tip of the join
    for (const at of [480, 515, 530, 560]) {
      const p = { drawDist: 0, legLo: 0, legHi: 0 };
      placeOnPath(at, 0, { at: new Float64Array(0), stop: new Int32Array(0) }, [{ arr: 0, dep: 0, dist: 0 }, { arr: 9, dep: 9, dist: stopAt }, { arr: 99, dep: 99, dist: g.length }], g.length, trainLength(d), p, new Uint8Array(4));
      const v = { ...train([[6, 46], [6, 46.001]], 0, d), geom: g, drawDist: p.drawDist, legLo: p.legLo, legHi: p.legHi } as Vehicle;
      const cars = carsOf(fill([v]), 'railcar');
      expect(cars).toHaveLength(8);
      for (const c of cars) {
        expect(c.length).toBe(26.5);
        expect(Number.isFinite(c.lon) && Number.isFinite(c.lat) && Number.isFinite(c.yaw)).toBe(true);
      }
    }
  });
});

describe('shape heading', () => {
  it('is constant within 2° along a noisy straight line of 1 m segments', () => {
    const xy: [number, number][] = [];
    let seed = 11;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
    for (let x = 0; x <= 800; x++) xy.push([x, 0.3 * rand()]);
    const geom = makePath(pts(xy));
    const mpp = metresPerPixel(12.5, 46);
    const vs: Vehicle[] = [];
    for (let d = 200; d <= 600; d += 2.3) vs.push({ ...v(`s${d}`, 6, 0), mode: 'bus', geom, drawDist: d, bearing: geom.poseAt(d, { lon: 0, lat: 0, bearing: 0 }).bearing } as Vehicle);
    const b = new VehicleBuffers();
    b.fill(vs, mpp);
    for (let i = 0; i < b.count; i++) expect(Math.abs(-b.angles[i] - 90)).toBeLessThan(2);
    const lamps = new Headlights();
    lamps.addShapes(vs.slice(0, 1), mpp);
    const kx = M_PER_DEG * Math.cos((46 * Math.PI) / 180);
    const dLat = ((lamps.positions[1] + lamps.positions[4]) / 2 - vs[0].lat) * M_PER_DEG;
    const dLon = ((lamps.positions[0] + lamps.positions[3]) / 2 - vs[0].lon) * kx;
    expect(Math.abs((Math.atan2(dLon, dLat) * 180) / Math.PI - 90)).toBeLessThan(2); // the lamps are ahead along the chord too
    expect(Math.max(...vs.map((x) => Math.abs(x.bearing - 90)))).toBeGreaterThan(10); // segment bearings would flicker
  });
});

describe('fillCandidates at the models level', () => {
  const M = 111195.0802;
  const north: [number, number][] = [[6, 46], [6, 46 + 1000 / M]];
  const project = (lon: number, lat: number) => ({ x: (lon - 6) * 1e6, y: -(lat - 46) * M });
  const ic = (id: string, lon: number) => ({ ...train(north.map(([x, y]) => [x + lon, y] as [number, number]), 500), id, lon, lat: 46 + 500 / M }) as Vehicle;
  type Cand = { id: string; x: number; y: number; x2?: number; y2?: number; rank: number };

  it('a long train is one body of one segment per car boundary plus its two half-car ends; shapes level only its midpoint', () => {
    const t = ic('ic', 0);
    const out: Cand[] = [];
    const n = fillCandidates([t], project, out, true);
    expect(n).toBe(9); // front end | 8 car centres | rear end: 9 segments
    // 8 cars of 26 m, gap 1: car centres 94.5 - 27 i m ahead of the midpoint (500 m); the ends lie half a car beyond
    expect(out[0].y).toBeCloseTo(-(500 + 94.5 + 13) * 1, 6); // front end, in the 1 px per metre test projection
    expect(out[0].y2).toBeCloseTo(-(500 + 94.5), 6); // front car centre
    expect(out[8].y).toBeCloseTo(-(500 + 94.5 - 7 * 27), 6); // rear car centre
    expect(out[8].y2).toBeCloseTo(-(500 + 94.5 - 7 * 27 - 13), 6); // rear end
    for (let i = 1; i < n; i++) expect(out[i].y).toBe(out[i - 1].y2); // a continuous polyline
    const m = fillCandidates([t], project, out, false);
    expect(m).toBe(1);
    expect(out[0].x2).toBeUndefined(); // a point again, though the object was reused
    expect(pickNearest(out.slice(0, m), out[0].x, out[0].y + 190, 16)).toBeNull();
  });

  it('counts a train once however many segments are near; overlapping trains still cycle between vehicles', () => {
    const a = ic('a', 0);
    const b = ic('b', 0.0000001);
    const out: Cand[] = [];
    const n = fillCandidates([a, b], project, out, true);
    expect(n).toBe(18);
    const at = out[2];
    const first = pickNearest(out.slice(0, n), at.x, at.y, 16);
    const second = pickNearest(out.slice(0, n), at.x, at.y, 16, { id: first!, x: at.x, y: at.y });
    const third = pickNearest(out.slice(0, n), at.x, at.y, 16, { id: second!, x: at.x, y: at.y });
    expect(new Set([first, second])).toEqual(new Set(['a', 'b']));
    expect(third).toBe(first);
  });

  it('still skips faded trains', () => {
    const out: Cand[] = [];
    expect(fillCandidates([{ ...ic('x', 0), alpha: 0.04 }], project, out, true)).toBe(0);
    expect(fillCandidates([{ ...ic('x', 0), alpha: 0.05 }], project, out, true)).toBe(9);
  });
});

describe('the drawn body width', () => {
  it('half the drawn width in pixels: at least 3 px up to zoom 16.8, then the real width', () => {
    // railcar 2.9 m: at zoom 16 boosted to 6 px (the 2x cap is not reached), at 18 true scale
    expect(bodyHalfWidthPx('rail', 16, 46.4)).toBeCloseTo(3.0, 6); // 2.9 x 1.7041 / 0.82363 / 2
    expect(bodyHalfWidthPx('rail', 16.4, 46.4)).toBeCloseTo(3.0, 6);
    expect(bodyHalfWidthPx('rail', 18, 46.4)).toBeCloseTo(2.9 / 2 / 0.20590808, 4); // 7.04 px
    expect(bodyHalfWidthPx('tram', 16, 46.4)).toBeCloseTo(3, 6); // 6 px across: under the cap
    expect(bodyHalfWidthPx('boat', 18, 46.4)).toBeCloseTo(9 / 2 / 0.20590808, 4);
  });

  it('candidates at the models level carry that reach, and none otherwise', () => {
    const project = (lon: number, lat: number) => ({ x: lon, y: lat });
    const out: { id: string; reach?: number }[] = [];
    const reach = (mode: string) => (mode === 'boat' ? 45 : 3);
    fillCandidates([{ id: 'b', lon: 1, lat: 2, mode: 'boat', alpha: 1 }], project, out as never, true, reach);
    expect(out[0].reach).toBe(45);
    fillCandidates([{ id: 'b', lon: 1, lat: 2, mode: 'boat', alpha: 1 }], project, out as never, false);
    expect(out[0].reach).toBeUndefined();
  });
});

describe('picking a long train anywhere on its body (zoom 17)', () => {
  const M = 111195.0802;
  const mpp = metresPerPixel(17, 46); // 0.4148 m per px: two IC car centres are 27.5 m = 66 px apart
  const KX = M * Math.cos((46 * Math.PI) / 180);
  const project = (lon: number, lat: number) => ({ x: ((lon - 6) * KX) / mpp, y: (-(lat - 46) * M) / mpp });
  const dims = dimsFor('rail', 'IC'); // 8 cars of 26.5 m, 1 m gaps: 219 m, front car centre 596.25 m for a midpoint of 500 m
  const ic = (id: string, east = 0, dimsOf = dims) =>
    ({ ...train([[6 + east / KX, 46], [6 + east / KX, 46 + 1000 / M]], 500, dimsOf), id, lon: 6 + east / KX, lat: 46 + 500 / M }) as Vehicle;
  const pick = (vs: Vehicle[], x: number, y: number, radius: number) => {
    const out: { id: string; x: number; y: number; rank: number }[] = [];
    const n = fillCandidates(vs, project, out, true);
    return pickNearest(out.slice(0, n), x, y, radius);
  };
  const along = (m: number, eastPx = 0) => {
    const p = project(6, 46 + m / M);
    return { x: p.x + eastPx, y: p.y };
  };

  it('the old rule misses the junction between cars 3 and 4: it is 33 px from both centres', () => {
    const out: { id: string; x: number; y: number; rank: number }[] = [];
    const j = along(596.25 - 2 * 27.5 - 13.75);
    const centre = along(596.25 - 2 * 27.5);
    expect(Math.hypot(j.x - centre.x, j.y - centre.y)).toBeCloseTo(13.75 / mpp, 6);
    const pts = [2, 3].map((i) => ({ id: 'ic', ...along(596.25 - i * 27.5), rank: 0 }));
    expect(pickNearest(pts, j.x, j.y, 28)).toBeNull(); // even the touch radius
    expect(fillCandidates([ic('ic')], project, out, true)).toBe(9);
  });

  it('selects the train on the junction between cars 3 and 4; 20 px to the side only for touch', () => {
    const j = along(596.25 - 2 * 27.5 - 13.75);
    expect(pick([ic('ic')], j.x, j.y, 16)).toBe('ic');
    expect(pick([ic('ic')], j.x + 20, j.y, 16)).toBeNull(); // mouse: 16 px
    expect(pick([ic('ic')], j.x - 20, j.y, 16)).toBeNull();
    expect(pick([ic('ic')], j.x + 20, j.y, 28)).toBe('ic'); // touch: 28 px
    expect(pick([ic('ic')], j.x + 28, j.y, 28)).toBe('ic');
    expect(pick([ic('ic')], j.x + 29, j.y, 28)).toBeNull();
  });

  it('reaches half a car beyond the end cars, and no further than the radius', () => {
    const front = along(596.25 + 13.25); // the front end of the body
    const ahead = along(596.25 + 13.25 + 15 * mpp); // 15 px past it
    expect(pick([ic('ic')], front.x, front.y, 16)).toBe('ic');
    expect(pick([ic('ic')], ahead.x, ahead.y, 16)).toBe('ic');
    const far = along(596.25 + 13.25 + 17 * mpp);
    expect(pick([ic('ic')], far.x, far.y, 16)).toBeNull();
    const rear = along(596.25 - 7 * 27.5 - 13.25 - 15 * mpp);
    expect(pick([ic('ic')], rear.x, rear.y, 16)).toBe('ic');
  });

  it('two parallel trains 12 px apart: the nearer body wins', () => {
    const a = ic('a');
    const b = ic('b', 12 * mpp);
    const j = along(596.25 - 2 * 27.5 - 13.75);
    expect(pick([a, b], j.x + 3, j.y, 16)).toBe('a'); // 3 px from a, 9 px from b
    expect(pick([a, b], j.x + 9, j.y, 16)).toBe('b');
    expect(pick([b, a], j.x + 9, j.y, 16)).toBe('b'); // not the order of the list
  });

  it('single-car vehicles stay points: only their own spot picks them', () => {
    const bus = { id: 'bus', mode: 'bus', alpha: 1, lon: 6, lat: 46.004, dims: dimsFor('bus', ''), geom: makePath([[6, 46], [6, 46.01]]), drawDist: 400 } as Vehicle;
    const out: { id: string; x: number; y: number; x2?: number; rank: number }[] = [];
    expect(fillCandidates([bus], project, out, true)).toBe(1);
    expect(out[0].x2).toBeUndefined();
    const p = project(6, 46.004);
    expect(pickNearest(out.slice(0, 1), p.x + 16, p.y, 16)).toBe('bus');
    expect(pickNearest(out.slice(0, 1), p.x + 17, p.y, 16)).toBeNull();
    expect(pickNearest(out.slice(0, 1), p.x, p.y + 6 / mpp * 2, 16)).toBeNull(); // not along its 12 m length
  });
});

describe('Vehicles at the models level', () => {
  it('hands deck the same mesh objects on consecutive updates: one layer per (kind, variant), windows in the mesh', () => {
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }), documentElement: {} });
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    const M = 111195.0802;
    const vs = [{ ...train([[6, 46], [6, 46 + 1000 / M]], 500), alpha: 0.5 } as Vehicle];
    const vehicles = new Vehicles(fakeMap() as never);
    vehicles.update(vs, 16, null);
    vehicles.update(vs, 16, null);
    vi.unstubAllGlobals();
    const [one, two] = given.slice(-2).map((g) => new Map(g.layers.map((l) => [l.id, l.props])));
    const meshIds = [...one.keys()].filter((id) => /^car-/.test(id));
    expect(meshIds.sort()).toEqual(['car-railcar-head', 'car-railcar-middle', 'car-railcar-tail']);
    expect([...one.keys()].some((id) => /^(body|glass)-/.test(id))).toBe(false);
    for (const id of meshIds) expect(two.get(id)!.mesh).toBe(one.get(id)!.mesh);
    const mesh = two.get('car-railcar-middle')!.mesh as { attributes: { colors: { value: Float32Array; size: number } } };
    expect(mesh.attributes.colors.size).toBe(3);
    expect(Math.min(...mesh.attributes.colors.value)).toBeCloseTo(0.15, 6);
    const colors = (id: string) => ((two.get(id)!.data as never) as { attributes: { getColor: { value: Uint8Array } } }).attributes.getColor.value;
    expect(colors('car-railcar-middle')[3]).toBe(128);
    expect(vehicles.drawn()).toMatchObject({ 'car-railcar-head': 1, 'car-railcar-middle': 6, 'car-railcar-tail': 1 });
    expect(two.get('labels')!.characterSet).toBe('auto'); // "Zürich", "É": the atlas takes the characters the labels use
  });

  it('keeps its own copy of the vehicle list: a caller rewriting its array cannot change what is drawn or picked', () => {
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }), documentElement: {} });
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    const M = 111195.0802;
    const vehicles = new Vehicles(fakeMap() as never);
    vi.unstubAllGlobals();
    const shared = [{ ...train([[6, 46], [6, 46 + 1000 / M]], 500), lon: 6, lat: 46.004 } as Vehicle];
    vehicles.update(shared, 11, null);
    const dots1 = given[given.length - 1].layers.find((l) => l.id === 'core')!.props.data;
    shared.length = 0; // what Live does at the start of its next frame
    const out: { id: string; x: number; y: number; rank: number }[] = [];
    expect(vehicles.candidates({ project: () => ({ x: 0, y: 0 }) } as never, out)).toBe(1);
    expect(vehicles.drawnPoint('ic')).not.toBeNull();
    vehicles.update([], 11, null);
    const dots2 = given[given.length - 1].layers.find((l) => l.id === 'core')!.props.data;
    expect(dots2).not.toBe(dots1); // a new data reference each frame, so deck notices the count change
    expect(dots2).toHaveLength(0);
  });
});

describe('Labels identity', () => {
  it('follows a replaced Vehicle object with the same id and line', () => {
    const mk = () => ({ ...v('a', 6.1, 0), line: 'S1' }) as Vehicle;
    const l = new Labels();
    const a = mk();
    const b = mk();
    expect(l.update([a], 14)).toBe(true);
    const version = l.version;
    expect(l.update([b], 14)).toBe(true);
    expect(l.data[0]).toBe(b);
    expect(l.version).toBeGreaterThan(version);
    expect(l.update([b], 14)).toBe(false);
  });
});

describe('Headlights', () => {
  it('puts two lamps at the nose of the leading car only', () => {
    const north: [number, number][] = [[6, 46], [6, 46 + 1000 / M_PER_DEG]];
    const scene = fill([train(north, 500)]); // 8 cars: head, 6 middle, tail
    const lamps = new Headlights();
    for (const b of scene.buffers) lamps.addCars(b);
    expect(lamps.count).toBe(2);
    const noseLat = 46 + (500 + 107.5 - 13 + 13 + 0.2) / M_PER_DEG; // head centre + half a car + 0.2 m
    expect(lamps.positions[1]).toBeCloseTo(noseLat, 6);
    expect(lamps.positions[4]).toBeCloseTo(noseLat, 6);
    expect(lamps.positions[3] - lamps.positions[0]).toBeGreaterThan(0); // the pair spans the track, west lamp first
    expect(lamps.positions[3] - lamps.positions[0]).toBeCloseTo(1.6 / (M_PER_DEG * Math.cos((46 * Math.PI) / 180)), 7);
    expect(lamps.colors[3]).toBe(255);
    expect(lamps.radii[0]).toBeCloseTo(0.35, 6);
  });

  it('follows the body width boost: lamps stay on the nose corners of a widened body', () => {
    const north: [number, number][] = [[6, 46], [6, 46 + 1000 / M_PER_DEG]];
    const lamps = new Headlights();
    lamps.addCars(fill([train(north, 500)]).get('railcar', 'head'), 2.2, 1.5);
    const kx = M_PER_DEG * Math.cos((46 * Math.PI) / 180);
    expect((lamps.positions[3] - lamps.positions[0]) * kx).toBeCloseTo(1.6 * 2.2, 3);
    expect((lamps.positions[3] - lamps.positions[0]) * kx).toBeLessThan(2.9 * 0.72 * 2.2); // inside the widened nose
    expect(lamps.radii[0]).toBeCloseTo(0.35 * 2.2, 6);
    expect(lamps.positions[2]).toBeCloseTo(1.5, 9);
  });

  it('keeps earlier lamps when it grows, and reuses its arrays', () => {
    const lamps = new Headlights();
    for (let i = 0; i < 100; i++) lamps.add(6 + i / 1000, 46, 90, 10, 255);
    expect(lamps.count).toBe(200);
    expect(lamps.positions[0]).toBeCloseTo(6 + 10 / (M_PER_DEG * Math.cos((46 * Math.PI) / 180)), 7);
    const p = lamps.positions;
    lamps.clear();
    lamps.add(6, 46, 0, 1, 255);
    expect(lamps.positions).toBe(p);
  });
});

describe('Headlights on shapes', () => {
  it('places the pair half a glyph ahead, converted from pixels, and skips faded vehicles', () => {
    const lat = 46.5;
    const zoom = 13;
    const mpp = metresPerPixel(zoom, lat);
    expect(mpp).toBeCloseTo((78271.517 * Math.cos((lat * Math.PI) / 180)) / 8192, 9);
    const lamps = new Headlights();
    const east = { id: 'e', lon: 6.6, lat, bearing: 90, mode: 'rail', alpha: 1 } as Vehicle;
    const gone = { ...east, id: 'g', alpha: 0.04 } as Vehicle;
    lamps.addShapes([gone, east], mpp);
    expect(lamps.count).toBe(2); // rail glyph is 28 px: 14 px ahead
    const ahead = (14 * mpp) / (111195.0802 * Math.cos((lat * Math.PI) / 180));
    expect(lamps.positions[0]).toBeCloseTo(6.6 + ahead, 7);
    expect(lamps.positions[3]).toBeCloseTo(6.6 + ahead, 7);
    expect(lamps.positions[1] - lamps.positions[4]).toBeCloseTo(1.6 / 111195.0802, 7); // east-facing: right is south, first lamp on the left
  });
});

describe('Vehicles.setSun', () => {
  const make = () => {
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }), documentElement: {} });
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    const centre = { lng: 6.14, lat: 46.2 };
    const getCenter = vi.fn(() => centre);
    const vehicles = new Vehicles(fakeMap({ getCenter }) as never);
    vi.unstubAllGlobals();
    const lights = vehicles as unknown as { sunLight: { direction: number[]; intensity: number }; ambientLight: { intensity: number }; fillLight: { intensity: number } };
    return { vehicles, centre, lights };
  };
  const noon = Date.UTC(2026, 5, 21, 11, 37);

  it('recomputes at most once per minute and mutates the same light objects', () => {
    const { vehicles, centre, lights } = make();
    const { sunLight, ambientLight, fillLight } = lights;
    const direction = sunLight.direction;
    vehicles.setSun(noon, centre.lng, centre.lat);
    const first = [...direction];
    expect(first[2]).toBeLessThan(-0.9); // sun high: light travels down
    expect(sunLight.intensity).toBeCloseTo(brightness(67.2).sun, 2);
    vehicles.setSun(noon + 20_000, centre.lng, centre.lat); // same minute: untouched even if the light were changed
    sunLight.intensity = 0.123;
    vehicles.setSun(noon + 40_000, centre.lng, centre.lat);
    expect(sunLight.intensity).toBe(0.123);
    vehicles.setSun(noon + 60_000 * 600, centre.lng, centre.lat); // ten hours later: night
    expect(sunLight.intensity).toBe(0);
    expect(ambientLight.intensity).toBeCloseTo(1.2, 6);
    expect(lights.sunLight).toBe(sunLight);
    expect(lights.sunLight.direction).toBe(direction);
    expect(lights.ambientLight).toBe(ambientLight);
    expect(lights.fillLight).toBe(fillLight);
  });

  it('sets sun, ambient and fill intensities from the sun altitude', () => {
    const { vehicles, centre, lights } = make();
    vehicles.setSun(noon, centre.lng, centre.lat); // summer midday, sun above 12 degrees
    const day = brightness(60);
    expect(lights.fillLight.intensity).toBe(0);
    expect(lights.sunLight.intensity).toBeCloseTo(brightness(67.2).sun, 2);
    expect(lights.ambientLight.intensity).toBeCloseTo(day.ambient, 6);
    vehicles.setSun(noon + 60_000 * 600, centre.lng, centre.lat); // deep night, sun below -6
    const night = brightness(-30);
    expect(night.fill).toBeCloseTo(0.6047, 3);
    expect(lights.fillLight.intensity).toBeCloseTo(night.fill, 6);
    expect(lights.sunLight.intensity).toBe(0);
    expect(lights.ambientLight.intensity).toBeCloseTo(1.2, 6);
  });

  it('recomputes within the same minute when the map centre moves by more than a degree', () => {
    const { vehicles, centre, lights } = make();
    vehicles.setSun(noon, centre.lng, centre.lat);
    lights.sunLight.intensity = 0.123;
    centre.lng += 0.5;
    vehicles.setSun(noon, centre.lng, centre.lat);
    expect(lights.sunLight.intensity).toBe(0.123);
    centre.lng += 1;
    vehicles.setSun(noon, centre.lng, centre.lat);
    expect(lights.sunLight.intensity).toBeCloseTo(brightness(67.2).sun, 2);
    lights.sunLight.intensity = 0.123;
    centre.lat -= 1.5;
    vehicles.setSun(noon, centre.lng, centre.lat);
    expect(lights.sunLight.intensity).toBeGreaterThan(0.55);
    expect(lights.sunLight.intensity).not.toBe(0.123);
  });
});

describe('selection ring: a constant size on screen', () => {
  it('has a pixel radius per level and mode', () => {
    // dots: the dot's radius + 4; shapes: half the glyph's length + 4
    expect(ringRadiusPx('dots', 'rail')).toBe(11);
    expect(ringRadiusPx('dots', 'bus')).toBe(7.5);
    expect(ringRadiusPx('shapes', 'rail')).toBe(18);
    expect(ringRadiusPx('shapes', 'tram')).toBe(15);
    expect(ringRadiusPx('shapes', 'bus')).toBe(12);
  });

  it('is drawn in pixels at the dots and shapes levels, never in metres', () => {
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }), documentElement: {} });
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    const M = 111195.0802;
    const long = { ...train([[6, 46], [6, 46 + 1000 / M]], 500), id: 'ic' } as Vehicle;
    const vehicles = new Vehicles(fakeMap() as never);
    vi.unstubAllGlobals();
    for (const [zoom, px] of [[11, 11], [14, 18]] as const) {
      vehicles.update([long], zoom, 'ic');
      const ring = given[given.length - 1].layers.find((l) => l.id === 'selected')!.props as {
        radiusUnits: string;
        radiusMinPixels: number;
        getRadius: (v: Vehicle) => number;
      };
      expect(ring.radiusUnits).toBe('pixels');
      expect(ring.radiusMinPixels).toBe(0);
      expect(ring.getRadius(long)).toBe(px);
      expect(vehicles.ring()).toEqual({ id: 'ic', radiusPx: px, lon: long.lon, lat: long.lat });
    }
    vehicles.update([long], 14, null);
    expect(vehicles.ring()).toBeNull();
  });
});

describe('over imagery', () => {
  const make = () => {
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }), documentElement: {} });
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    const vehicles = new Vehicles(fakeMap() as never);
    vi.unstubAllGlobals();
    return vehicles;
  };
  const ids = () => given[given.length - 1].layers.map((l) => l.id);
  const props = (id: string) => given[given.length - 1].layers.find((l) => l.id === id)!.props as Record<string, any>;
  const one = { ...v('a', 6.1, 90), mode: 'bus', alpha: 1 } as Vehicle;

  it('outlines dots and the ring only when asked, and drops it again', () => {
    const vehicles = make();
    vehicles.update([one], 11, 'a');
    expect(props('core').stroked).toBeFalsy();
    expect(ids()).not.toContain('selected-edge');
    vehicles.setOverImagery(true);
    vehicles.update([one], 11, 'a');
    expect(props('core').stroked).toBe(true);
    expect(props('core').getLineWidth).toBe(1.5);
    expect(ids().indexOf('selected-edge')).toBe(ids().indexOf('selected') - 1); // under the ring
    vehicles.setOverImagery(false);
    vehicles.update([one], 11, 'a');
    expect(props('core').stroked).toBeFalsy();
    expect(ids()).not.toContain('selected-edge');
  });

  it('draws a larger dark shape under the 2D shapes', () => {
    const vehicles = make();
    vehicles.setOverImagery(true);
    vehicles.update([one], 14, null);
    expect(ids().indexOf('shapes-edge')).toBe(ids().indexOf('shapes') - 1);
    expect(props('shapes-edge').sizeScale).toBeGreaterThan(1);
    expect(props('shapes').sizeScale).toBe(1);
    vehicles.setOverImagery(false);
    vehicles.update([one], 14, null);
    expect(ids()).not.toContain('shapes-edge');
  });
});

describe('selection at the models level', () => {
  const M = 111195.0802;
  const make = () => {
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }), documentElement: {} });
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    const vehicles = new Vehicles(fakeMap({ getCenter: () => ({ lng: 6, lat: 46.4 }) }) as never);
    vi.unstubAllGlobals();
    return vehicles;
  };
  const long = () => ({ ...train([[6, 46], [6, 46 + 1000 / M]], 500), id: 'ic', lon: 6, lat: 46 + 500 / M }) as Vehicle;
  const layer = (id: string) => given[given.length - 1].layers.find((l) => l.id === id);

  it('draws nothing round the selected train: no ring, no band, and its colour is unchanged', () => {
    const vehicles = make();
    const t = long();
    vehicles.update([t], 17, null);
    const plain = given[given.length - 1].layers.map((l) => l.id);
    const colour = () => Array.from((layer('car-railcar-head')!.props.data as { attributes: { getColor: { value: Uint8Array } } }).attributes.getColor.value.slice(0, 4));
    const before = colour();
    vehicles.update([t], 17, 'ic');
    expect(layer('selected')).toBeUndefined();
    expect(layer('outline')).toBeUndefined();
    expect(vehicles.ring()).toBeNull();
    expect(given[given.length - 1].layers.map((l) => l.id)).toEqual(plain); // the same layers as unselected
    expect(colour()).toEqual(before);
    expect(colour()).toEqual([235, 0, 0, 255]);
    vehicles.update([t], 14, 'ic'); // zoomed out: the ring is back
    expect(layer('selected')).toBeTruthy();
  });

  it('the selected label clears the body', () => {
    const vehicles = make();
    const bus = { ...train([[6, 46], [6, 46 + 1000 / M]], 500, { cars: 1, carLength: 12, gap: 1 }), id: 'b', mode: 'bus', line: '3', lon: 6, lat: 46 + 500 / M } as Vehicle;
    vehicles.update([bus], 18, 'b');
    const text = layer('labels')!.props as { getPixelOffset: (v: Vehicle) => [number, number] };
    const [dx, dy] = text.getPixelOffset(bus);
    // the bus runs up the screen (north): the label sits beside it, past half the body's width
    expect(dy).toBe(0);
    expect(dx).toBeGreaterThan(2.55 / metresPerPixel(18, 46.4) / 2);
  });
});

describe('one colour at every level', () => {
  const M = 111195.0802;
  const north: [number, number][] = [[6, 46], [6, 46 + 1000 / M]];
  type Spec = { mode: Vehicle['mode']; line: string; category: string; operator: string; color?: string };
  const kinds: [string, Spec, [number, number, number]][] = [
    ['an IC', { mode: 'rail', line: 'IC1', category: 'IC', operator: 'SBB' }, [0xf5, 0, 0]],
    ['a Léman Express train', { mode: 'rail', line: 'RL4', category: 'R', operator: 'SBB' }, [0x8a, 0x63, 0xc8]],
    ['a TER', { mode: 'rail', line: 'C13', category: 'TER', operator: 'SNCF' }, [0x67, 0x7b, 0x8d]],
    ['a tram', { mode: 'tram', line: '15', category: 'T', operator: 'TPG' }, [0xd2, 0xa4, 0x5d]],
    ['a bus', { mode: 'bus', line: '3', category: 'B', operator: 'TPG' }, [0x80, 0xd8, 0xf0]],
    ['a boat', { mode: 'boat', line: 'M1', category: '', operator: 'Mouettes' }, [0x40, 0xd8, 0xa0]],
    ['a coloured line', { mode: 'bus', line: '9', category: 'B', operator: 'TPG', color: '#123456' }, [63, 98, 135]],
  ];

  for (const [what, extra, want] of kinds) {
    it(`${what} has the same colour as dots, shapes and 3D bodies`, () => {
      vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }), documentElement: {} });
      vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
      const car = {
        ...train(north, 500, { cars: 1, carLength: 12, gap: 1 }),
        mode: extra.mode,
        line: extra.line,
        id: 'x',
        rgb: vehicleColor(extra),
        lon: 6,
        lat: 46.004,
      } as Vehicle;
      const vehicles = new Vehicles(fakeMap() as never);
      vi.unstubAllGlobals();
      const colourOf = (zoom: number, layer: string): number[] => {
        vehicles.update([car], zoom, null);
        const props = given[given.length - 1].layers.find((l) => l.id === layer)!.props as Record<string, any>;
        if (layer === 'core') return Array.from(props.getFillColor(car, { target: [0, 0, 0, 0] }) as number[]).slice(0, 3);
        return Array.from(props.data.attributes.getColor.value.slice(0, 3) as Uint8Array);
      };
      expect(colourOf(11, 'core')).toEqual(want); // dots
      expect(colourOf(14, 'shapes')).toEqual(want); // shapes
      const models = given.length;
      vehicles.update([car], 17, null);
      const mesh = given[models].layers.find((l) => /^car-/.test(l.id))!.props as Record<string, any>;
      expect(Array.from(mesh.data.attributes.getColor.value.slice(0, 3) as Uint8Array)).toEqual(want); // models
    });
  }
});

describe('label thinning in Vehicles', () => {
  const lv = (id: string, line: string, mode: Vehicle['mode'], lon: number): Vehicle =>
    ({ ...v(id, lon, 0), lat: 46, line, mode, rgb: [1, 2, 3] }) as Vehicle;
  const run = (vs: Vehicle[], selected: string | null) => {
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }), documentElement: {} });
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    const vehicles = new Vehicles(fakeMap() as never);
    vi.unstubAllGlobals();
    vehicles.update(vs, 14, selected);
    const text = given[given.length - 1].layers.find((l) => l.id === 'labels')!.props as Record<string, any>;
    const alpha = (i: number) => text.getColor(text.data[i], { target: [0, 0, 0, 0], index: i })[3] as number;
    return { vehicles, text, alpha };
  };

  it('draws the rail label and leaves the bus label under it clear; both still get a vehicle', () => {
    // 6 E 46 N is the centre of the fake view; 0.00001 degree is a few hundredths of a pixel apart at zoom 14
    const { vehicles, text, alpha } = run([lv('bus', '14', 'bus', 6.00001), lv('rail', 'S1', 'rail', 6), lv('far', '9', 'bus', 6.01)], null);
    expect(text.data.map((x: Vehicle) => x.line)).toEqual(['14', 'S1', '9']);
    expect([alpha(0), alpha(1), alpha(2)]).toEqual([0, 255, 255]);
    expect(vehicles.labelBoxes().map((b) => b.line)).toEqual(['S1', '9']);
    expect(vehicles.drawn()['shapes']).toBe(3);
  });

  it('always draws the selected vehicle label, above the ring', () => {
    const { vehicles, text, alpha } = run([lv('bus', '14', 'bus', 6.00001), lv('rail', 'S1', 'rail', 6)], 'bus');
    expect([alpha(0), alpha(1)]).toEqual([255, 0]);
    expect(text.getPixelOffset(text.data[0])).toEqual([0, -28]);
    expect(text.getPixelOffset(text.data[1])).toEqual([0, -18]);
    expect(vehicles.labelBoxes().map((b) => b.line)).toEqual(['14']);
  });

  it('moves the selected label up when selection changes and back when it ends: the accessor trigger follows the id', () => {
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }), documentElement: {} });
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    const vehicles = new Vehicles(fakeMap() as never);
    vi.unstubAllGlobals();
    const vs = [lv('bus', '14', 'bus', 6.00001), lv('far', '9', 'bus', 6.01)];
    const text = () => given[given.length - 1].layers.find((l) => l.id === 'labels')!.props as Record<string, any>;
    vehicles.update(vs, 14, null);
    const none = text().updateTriggers.getPixelOffset;
    vehicles.update(vs, 14, 'bus');
    const sel = text().updateTriggers.getPixelOffset;
    vehicles.update(vs, 14, null);
    const back = text().updateTriggers.getPixelOffset;
    expect(none).toBeNull();
    expect(sel).toBe('bus');
    expect(back).toBeNull();
    expect(sel).not.toBe(none); // deck re-reads a function accessor only when its trigger changes
    vehicles.update(vs, 14, 'bus');
    expect(text().getPixelOffset(vs[0])).toEqual([0, -28]);
    expect(text().getPixelOffset(vs[1])).toEqual([0, -18]);
  });

  it('measures the label widths again once the fonts have loaded', () => {
    const fonts = new EventTarget() as EventTarget & { ready: Promise<void> };
    fonts.ready = new Promise(() => {});
    let width = 7;
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }), documentElement: {} });
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    const vehicles = new Vehicles(fakeMap() as never);
    vi.unstubAllGlobals();
    resetLabelMeasure();
    vi.stubGlobal('document', { fonts, createElement: () => ({ getContext: () => ({ measureText: () => ({ width }), set font(_: string) {} }) }) });
    vehicles.update([lv('w1', 'WIDTHPROBE', 'rail', 6)], 14, null);
    expect(vehicles.labelBoxes()[0].x1 - vehicles.labelBoxes()[0].x0).toBe(7 + 6);
    width = 40; // the real font is wider than the fallback
    fonts.dispatchEvent(new Event('loadingdone'));
    vehicles.update([lv('w1', 'WIDTHPROBE', 'rail', 6)], 14, null);
    vi.unstubAllGlobals();
    expect(vehicles.labelBoxes()[0].x1 - vehicles.labelBoxes()[0].x0).toBe(40 + 6);
    resetLabelMeasure();
  });

  it('gives the labels, the ring, the dots and the shapes a constant pixel size when pitched', () => {
    const { text } = run([lv('rail', 'S1', 'rail', 6)], 'rail');
    const layers = given[given.length - 1].layers;
    const byId = (id: string) => layers.find((l) => l.id === id)!.props as Record<string, any>;
    for (const props of [text, byId('selected'), byId('shapes')]) expect(props.extensions[0].constructor.extensionName).toBe('ConstantPixelSize');
    expect(byId('shapes').billboard).toBe(false); // flat on the map
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }), documentElement: {} });
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    const vehicles = new Vehicles(fakeMap() as never);
    vi.unstubAllGlobals();
    vehicles.update([lv('rail', 'S1', 'rail', 6)], 11, null);
    const dots = given[given.length - 1].layers;
    for (const id of ['glow', 'core']) expect((dots.find((l) => l.id === id)!.props as Record<string, any>).extensions[0].constructor.extensionName).toBe('ConstantPixelSize');
  });
});

describe('ConstantPixelSize against the installed deck.gl', () => {
  // the hook it injects into, and every name its code uses, must still be in the vertex shaders of the layers it is used on
  const root = path.resolve(import.meta.dirname, '../../node_modules/@deck.gl/layers');
  const shaders = [
    'dist/scatterplot-layer/scatterplot-layer-vertex.glsl.js',
    'dist/icon-layer/icon-layer-vertex.glsl.js',
    'dist/text-layer/multi-icon-layer/multi-icon-layer-vertex.glsl.js',
    'dist/text-layer/text-background-layer/text-background-layer-vertex.glsl.js',
  ];
  for (const file of shaders) {
    it(`${file.split('/').pop()} still has the hook and the names`, () => {
      const src = readFileSync(path.join(root, file), 'utf8');
      for (const name of ['DECKGL_FILTER_SIZE(', 'geometry.worldPosition = instancePositions;', 'project_position_to_clipspace(']) {
        expect(src, name).toContain(name);
      }
      expect(Object.keys(CONSTANT_PIXEL_INJECT)).toEqual(['vs:DECKGL_FILTER_SIZE']);
    });
  }
});

describe('a picture that has not changed is not drawn again', () => {
  // at zoom 11 a degree of longitude is 512 * 2^11 / 360 = 2912.7 px
  const PX11 = (512 * 2 ** 11) / 360;
  const PX14 = (512 * 2 ** 14) / 360;
  let now = 1000;
  beforeEach(() => {
    now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
  });
  afterEach(() => void vi.restoreAllMocks());

  const make = (extra: object = {}) => {
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }), documentElement: {} });
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    const vehicles = new Vehicles(fakeMap(extra) as never);
    vi.unstubAllGlobals();
    return vehicles;
  };
  const dot = (id: string, lon: number): Vehicle => ({ ...v(id, lon, 0), lat: 46, line: '', mode: 'bus' }) as Vehicle;
  /** How many times `run` handed deck new layers. */
  const draws = (run: () => void) => {
    const before = given.length;
    run();
    return given.length - before;
  };

  it('dots, camera still: drawn again only once a vehicle is 0.3 px from where it was drawn', () => {
    const vehicles = make();
    const a = dot('a', 6);
    const b = dot('b', 6.01);
    const vs = [a, b];
    expect(draws(() => vehicles.update(vs, 11, null))).toBe(1);
    expect(draws(() => vehicles.update(vs, 11, null))).toBe(0);
    b.lon += 0.2 / PX11;
    expect(draws(() => vehicles.update(vs, 11, null))).toBe(0);
    b.lon += 0.2 / PX11; // 0.4 px from where it is drawn
    expect(draws(() => vehicles.update(vs, 11, null))).toBe(1);
    const core = given[given.length - 1].layers.find((l) => l.id === 'core')!.props as Record<string, any>;
    expect(core.getPosition(b, { target: [0, 0, 0] })[0]).toBe(b.lon); // drawn where it is now
    expect(draws(() => vehicles.update(vs, 11, null))).toBe(0);
    // the list the debug hook and the picking read is still the one drawn
    expect(vehicles.drawnVehicles()).toEqual(vs);
  });

  it('a pitched map draws the near ground larger: less movement is needed', () => {
    const flat = make();
    const pitched = make({ getPitch: () => 60 });
    for (const [vehicles, want] of [[flat, 0], [pitched, 1]] as const) {
      const a = dot('a', 6);
      vehicles.update([a], 11, null);
      a.lon += 0.25 / PX11; // 0.39 px at the bottom of a screen pitched by 60 degrees
      expect(draws(() => vehicles.update([a], 11, null))).toBe(want);
    }
  });

  it('draws again when the ground changes under still vehicles (elevation tiles arrive), at their new height', () => {
    const height = { m: 400 };
    const vehicles = make({ getTerrain: () => ({}), queryTerrainElevation: () => height.m, getCameraTargetElevation: () => 375 });
    const vs = [dot('a', 6)];
    expect(draws(() => vehicles.update(vs, 11, null))).toBe(1);
    expect(draws(() => vehicles.update(vs, 11, null))).toBe(0);
    const z = () => {
      const get = given[given.length - 1].layers.find((l) => l.id === 'core')!.props.getPosition as (v: Vehicle, o: { target: number[] }) => ArrayLike<number>;
      return get(vs[0], { target: [0, 0, 0] })[2];
    };
    expect(z()).toBe(400);
    height.m = 430;
    groundChanged();
    expect(draws(() => vehicles.update(vs, 11, null))).toBe(1);
    expect(z()).toBe(430);
    // back on a flat map for the tests after this one
    groundFrame({ getTerrain: () => null } as never);
  });

  it('any change of the camera or of the canvas draws', () => {
    const centre = { lng: 6, lat: 46 };
    const cam = { bearing: 0, pitch: 0 };
    const canvas = { clientWidth: 1000, clientHeight: 800 };
    const vehicles = make({ getCenter: () => centre, getBearing: () => cam.bearing, getPitch: () => cam.pitch, getCanvas: () => canvas });
    const vs = [dot('a', 6)];
    let zoom = 11;
    const drawn = () => draws(() => vehicles.update(vs, zoom, null));
    expect(drawn()).toBe(1);
    expect(drawn()).toBe(0);
    for (const change of [() => (centre.lng += 1e-7), () => (centre.lat += 1e-7), () => (zoom += 0.001), () => (cam.bearing += 0.01), () => (cam.pitch += 0.01), () => (canvas.clientWidth += 1), () => (canvas.clientHeight += 1)]) {
      change();
      expect(drawn()).toBe(1);
      expect(drawn()).toBe(0);
    }
  });

  it('a new selection, the imagery, the stops under the vehicles, the list and the fade draw', () => {
    const vehicles = make();
    const a = dot('a', 6);
    const b = dot('b', 6.01);
    let vs = [a, b];
    let selected: string | null = null;
    const drawn = () => draws(() => vehicles.update(vs, 11, selected));
    drawn();
    expect(drawn()).toBe(0);
    selected = 'a';
    expect(drawn()).toBe(1);
    expect(drawn()).toBe(0);
    selected = null;
    expect(drawn()).toBe(1);
    vehicles.setOverImagery(true);
    expect(drawn()).toBe(1);
    expect(drawn()).toBe(0);
    const under = [{ id: 'stops-0', props: {} }];
    vehicles.setUnderlay(under);
    expect(drawn()).toBe(1);
    vehicles.setUnderlay(under); // the stops hand back the same array while nothing of theirs changed
    expect(drawn()).toBe(0);
    vehicles.setUnderlay([...under]);
    expect(drawn()).toBe(1);
    vs = [a]; // a trip ended
    expect(drawn()).toBe(1);
    expect(given[given.length - 1].layers.find((l) => l.id === 'core')!.props.data).toHaveLength(1);
    vs = [{ ...a } as Vehicle]; // re-added: a new object at the same place
    expect(drawn()).toBe(1);
    expect(drawn()).toBe(0);
    vs[0].alpha = 0.5; // fading out
    expect(drawn()).toBe(1);
    expect(drawn()).toBe(0);
  });

  it('a still picture is drawn again after half a second at the latest', () => {
    const vehicles = make();
    const vs = [dot('a', 6)];
    vehicles.update(vs, 11, null);
    now += 499;
    expect(draws(() => vehicles.update(vs, 11, null))).toBe(0);
    now += 1;
    expect(draws(() => vehicles.update(vs, 11, null))).toBe(1);
    now += 499;
    expect(draws(() => vehicles.update(vs, 11, null))).toBe(0);
  });

  it('the 3D models are drawn every time', () => {
    const vehicles = make();
    const M = 111195.0802;
    const vs = [train([[6, 46], [6, 46 + 1000 / M]], 500) as Vehicle];
    for (let i = 0; i < 3; i++) expect(draws(() => vehicles.update(vs, 16.5, null))).toBe(1);
  });

  it('shapes: a label held under another is drawn every time until it has gone', () => {
    const vehicles = make();
    const lab = (id: string, line: string, mode: Vehicle['mode'], lon: number): Vehicle => ({ ...v(id, lon, 0), lat: 46, line, mode }) as Vehicle;
    const bus = lab('bus', '14', 'bus', 6);
    const rail = lab('rail', 'S1', 'rail', 6 + 2 / PX14);
    const shown = () => vehicles.labelBoxes().map((b) => b.line);
    expect(draws(() => vehicles.update([bus], 14, null))).toBe(1);
    expect(draws(() => vehicles.update([bus], 14, null))).toBe(0);
    const both = [bus, rail];
    expect(draws(() => vehicles.update(both, 14, null))).toBe(1); // the train arrives over the bus: its label is held
    expect(shown()).toEqual(['14', 'S1']);
    now += 16;
    expect(draws(() => vehicles.update(both, 14, null))).toBe(1);
    now += 283;
    expect(draws(() => vehicles.update(both, 14, null))).toBe(1);
    expect(shown()).toEqual(['14', 'S1']);
    now += 1; // 300 ms: the bus label goes, on that very call
    expect(draws(() => vehicles.update(both, 14, null))).toBe(1);
    expect(shown()).toEqual(['S1']);
    now += 16;
    expect(draws(() => vehicles.update(both, 14, null))).toBe(0);
  });

  it('shapes: nightfall (the headlights) and newly loaded fonts (the label widths) draw', () => {
    const vehicles = make();
    const noon = Date.UTC(2026, 5, 21, 11, 37);
    const vs = [{ ...v('a', 6, 0), lat: 46, line: 'S1', mode: 'rail', geom: makePath([[6, 46], [6.01, 46]]), drawDist: 300 } as Vehicle];
    vehicles.setSun(noon, 6, 46);
    vehicles.update(vs, 14, null);
    expect(draws(() => vehicles.update(vs, 14, null))).toBe(0);
    vehicles.setSun(noon + 60_000 * 600, 6, 46);
    expect(draws(() => vehicles.update(vs, 14, null))).toBe(1);
    expect(vehicles.drawn().headlights).toBe(2);
    expect(draws(() => vehicles.update(vs, 14, null))).toBe(0);
    forgetLabelWidths();
    expect(draws(() => vehicles.update(vs, 14, null))).toBe(1);
    expect(draws(() => vehicles.update(vs, 14, null))).toBe(0);
  });
});
