import { describe, expect, it, vi } from 'vitest';
import type { Vehicle } from './live';
import { makePath } from './path';
import { dimsFor, drawDistance, trainLength } from './chain';
import { pickNearest } from './pick';
import { CarBuffers, fillCandidates, Headlights, Labels, metresPerPixel, Vehicles, VehicleBuffers } from './vehicles';
import { brightness } from './sun';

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
  return { id, lon, lat: 46.2, bearing, mode: 'rail', color: '#ff0000', alpha } as Vehicle;
}

describe('VehicleBuffers', () => {
  const three = [v('a', 6.1, 90), v('b', 6.2, 0), v('c', 6.3, 180, 0.5)];

  it('reuses its arrays', () => {
    const b = new VehicleBuffers();
    b.fill(three);
    const p = b.positions;
    b.fill(three);
    expect(b.positions).toBe(p);
    expect(b.count).toBe(3);
    expect(b.ids).toEqual(['a', 'b', 'c']);
    expect(b.angles[0]).toBeCloseTo(-90, 3); // heading east
    expect(Array.from(b.positions.slice(3, 6))).toEqual([expect.closeTo(6.2, 5), expect.closeTo(46.2, 5), 0]);
    expect(Array.from(b.colors.slice(0, 4))).toEqual([255, 0, 0, 255]);
    expect(b.colors[11]).toBe(128);
  });

  it('grows by doubling and keeps the data', () => {
    const b = new VehicleBuffers();
    const many = Array.from({ length: 700 }, (_, i) => v(`t${i}`, 6 + i / 1000, 45));
    b.fill(three);
    const small = b.positions.length;
    b.fill(many);
    expect(b.count).toBe(700);
    expect(b.positions.length).toBe(small * 4); // 256 -> 512 -> 1024 vehicles
    expect(b.ids[699]).toBe('t699');
    expect(b.angles[699]).toBeCloseTo(-45, 3);
  });
});

const M_PER_DEG = 111195.0802;

function train(points: [number, number][], mid: number, dims = { cars: 8, carLength: 26, gap: 1 }): Vehicle {
  const geom = makePath(points);
  return {
    id: 'ic', mode: 'rail', color: '#ff0000', body: '#eb0000', alpha: 1, lon: 0, lat: 0, bearing: 0,
    dims, geom, drawDist: mid, legLo: 0, legHi: geom.length,
  } as Vehicle;
}

describe('CarBuffers', () => {
  const north: [number, number][] = [[6, 46], [6, 46 + 1000 / M_PER_DEG]];

  it('places each car at its own distance', () => {
    // 8 cars of 26 m and 7 gaps of 1 m = 215 m; first car centre at 500 + 107.5 - 13 = 594.5 m... minus half a car: 594.5? no: 500 + 107.5 - 13.25 below
    const cars = new CarBuffers();
    cars.fill([train(north, 500)], 'railcar');
    expect(cars.count).toBe(8);
    expect(cars.positions[1]).toBeCloseTo(46 + (500 + 107.5 - 13) / M_PER_DEG, 7);
    expect(cars.positions[4]).toBeCloseTo(46 + (500 + 107.5 - 13 - 27) / M_PER_DEG, 7);
    expect(cars.lengths[0]).toBe(26);
    expect(cars.orientations[1]).toBeCloseTo(0, 6); // heading north: yaw 0
    expect(Array.from(cars.owner.slice(0, 8))).toEqual(Array(8).fill(0));
  });

  it('only takes vehicles of its kind, and lightens the selected one', () => {
    const bus = { ...train(north, 500, { cars: 1, carLength: 12, gap: 1 }), id: 'b', mode: 'bus', body: '#000000' } as Vehicle;
    const cars = new CarBuffers();
    cars.fill([train(north, 500), bus], 'bus', 'b');
    expect(cars.count).toBe(1);
    expect(cars.owner[0]).toBe(1);
    expect(Array.from(cars.colors.slice(0, 4))).toEqual([64, 64, 64, 255]);
  });

  it('heads east along an eastbound path', () => {
    const east: [number, number][] = [[6, 46], [6 + 1000 / (M_PER_DEG * Math.cos((46 * Math.PI) / 180)), 46]];
    const cars = new CarBuffers();
    cars.fill([train(east, 500)], 'railcar');
    expect(cars.orientations[1]).toBeCloseTo(-90, 3);
  });

  it('bends through a curve: cars lie on the arc, nose to tail', () => {
    // quarter circle of radius 150 m, from heading north to heading east
    const R = 150;
    const cx = 6;
    const cy = 46;
    const kx = M_PER_DEG * Math.cos((46 * Math.PI) / 180);
    const pts: [number, number][] = [];
    for (let i = 0; i <= 90; i++) {
      const a = (i * Math.PI) / 180; // swept clockwise around a centre R east of the start
      pts.push([cx + (R - R * Math.cos(a)) / kx, cy + (R * Math.sin(a)) / M_PER_DEG]);
    }
    const v = train(pts, (Math.PI / 2) * R * 0.5, { cars: 4, carLength: 26, gap: 1 });
    const cars = new CarBuffers();
    cars.fill([v], 'railcar');
    expect(cars.count).toBe(4);
    const centre = [cx + R / kx, cy]; // circle centre: east of the start
    const at = (i: number) => [cars.positions[i * 3], cars.positions[i * 3 + 1]];
    const yaws = [] as number[];
    for (let i = 0; i < 4; i++) {
      const [x, y] = at(i);
      const r = Math.hypot((x - centre[0]) * kx, (y - centre[1]) * M_PER_DEG);
      expect(r).toBeLessThan(R + 0.01);
      expect(r).toBeGreaterThan(R - 1.5); // a 26 m chord sits ~0.56 m inside the arc
      yaws.push(cars.orientations[i * 3 + 1]);
      if (i > 0) {
        const [px, py] = at(i - 1);
        const gap = Math.hypot((px - x) * kx, (py - y) * M_PER_DEG);
        expect(gap).toBeGreaterThan(26.5); // centres a car + gap apart along the arc, chord a hair shorter
        expect(gap).toBeLessThan(27.01);
      }
    }
    // the front car (index 0) has turned further toward east than the rear car: yaw falls from 0 toward -90
    expect(yaws[0]).toBeLessThan(yaws[3]);
    expect(yaws[0] - yaws[3]).toBeCloseTo(-(3 * 27 * 180) / (Math.PI * R), 0);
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

describe('CarBuffers variants, fade and legs', () => {
  const M = 111195.0802;
  const north: [number, number][] = [[6, 46], [6, 46 + 1000 / M]];

  it('uses head, middle x3, tail in path order for 5 cars, and single for one', () => {
    const cars = new CarBuffers();
    cars.fill([train(north, 500, { cars: 5, carLength: 20, gap: 1 })], 'railcar');
    expect(cars.variants.slice(0, cars.count)).toEqual(['head', 'middle', 'middle', 'middle', 'tail']);
    const bus = { ...train(north, 500, { cars: 1, carLength: 12, gap: 1 }), mode: 'bus' } as Vehicle;
    cars.fill([bus], 'bus');
    expect(cars.variants.slice(0, cars.count)).toEqual(['single']);
  });

  it('writes only the asked variant', () => {
    const cars = new CarBuffers();
    cars.fill([train(north, 500, { cars: 5, carLength: 20, gap: 1 })], 'railcar', null, 'middle');
    expect(cars.count).toBe(3);
    cars.fill([train(north, 500, { cars: 5, carLength: 20, gap: 1 })], 'railcar', null, 'head');
    expect(cars.count).toBe(1);
    expect(cars.positions[1]).toBeCloseTo(46 + (500 + (5 * 20 + 4) / 2 - 10) / M, 7); // the front car
  });

  it('glass alpha follows the body alpha for every car', () => {
    const half = { ...train(north, 500), alpha: 0.5 } as Vehicle;
    const cars = new CarBuffers();
    cars.fill([half], 'railcar');
    expect(cars.count).toBe(8);
    for (let i = 0; i < 8; i++) {
      expect(cars.colors[i * 4 + 3]).toBe(128);
      expect(cars.glassColors[i * 4 + 3]).toBe(cars.colors[i * 4 + 3]);
      expect(Array.from(cars.glassColors.slice(i * 4, i * 4 + 3))).toEqual([22, 28, 38]);
    }
  });

  it('long-distance dims (26.5 m cars): first car centre from its own arithmetic', () => {
    const d = dimsFor('rail', 'IC');
    const full = d.cars * d.carLength + (d.cars - 1) * d.gap; // 219
    const cars = new CarBuffers();
    cars.fill([train(north, 500, d)], 'railcar');
    expect(cars.count).toBe(d.cars);
    expect(cars.positions[1]).toBeCloseTo(46 + (500 + full / 2 - d.carLength / 2) / M, 7);
    expect(cars.lengths[0]).toBeCloseTo(26.5, 5);
  });

  it('keeps every car inside a leg shorter than the train, and near a path end', () => {
    const geom = makePath(north);
    // wanted midpoints as the model would give them; Live clamps them to the leg with drawDistance
    for (const [want, lo, hi] of [[100, 0, 100], [500, 400, 560], [20, 0, 1000], [990, 0, 1000]] as const) {
      const mid = drawDistance(want, lo, hi, trainLength({ cars: 8, carLength: 26, gap: 1 }));
      const v = { ...train(north, mid), geom, drawDist: mid, legLo: lo, legHi: hi } as Vehicle;
      const cars = new CarBuffers();
      cars.fill([v], 'railcar');
      for (let i = 0; i < cars.count; i++) {
        const lat = cars.positions[i * 3 + 1];
        expect(Number.isFinite(lat)).toBe(true);
        const d = (lat - 46) * M;
        expect(d).toBeGreaterThanOrEqual(lo - 1e-3);
        expect(d).toBeLessThanOrEqual(hi + 1e-3);
        expect(Number.isFinite(cars.orientations[i * 3 + 1])).toBe(true);
        expect(cars.lengths[i]).toBeGreaterThan(0);
      }
    }
  });
});

describe('fillCandidates at the models level', () => {
  const M = 111195.0802;
  const north: [number, number][] = [[6, 46], [6, 46 + 1000 / M]];
  const project = (lon: number, lat: number) => ({ x: (lon - 6) * 1e6, y: -(lat - 46) * M });
  const ic = (id: string, lon: number) => ({ ...train(north.map(([x, y]) => [x + lon, y] as [number, number]), 500), id, lon, lat: 46 + 500 / M }) as Vehicle;

  it('every car of a long train picks the train; shapes level only its midpoint', () => {
    const t = ic('ic', 0);
    const out: { id: string; x: number; y: number; rank: number }[] = [];
    const n = fillCandidates([t], project, out, true);
    expect(n).toBe(8);
    const last = out[7]; // the rear car, about 190 m (and 190 px here) behind the midpoint
    expect(pickNearest(out.slice(0, n), last.x + 3, last.y, 16)).toBe('ic');
    const m = fillCandidates([t], project, out, false);
    expect(m).toBe(1);
    expect(pickNearest(out.slice(0, m), last.x + 3, last.y, 16)).toBeNull();
  });

  it('counts a train once however many cars are near; overlapping trains still cycle between vehicles', () => {
    const a = ic('a', 0);
    const b = ic('b', 0.0000001);
    const out: { id: string; x: number; y: number; rank: number }[] = [];
    const n = fillCandidates([a, b], project, out, true);
    expect(n).toBe(16);
    const at = out[2];
    const first = pickNearest(out.slice(0, n), at.x, at.y, 16);
    const second = pickNearest(out.slice(0, n), at.x, at.y, 16, { id: first!, x: at.x, y: at.y });
    const third = pickNearest(out.slice(0, n), at.x, at.y, 16, { id: second!, x: at.x, y: at.y });
    expect(new Set([first, second])).toEqual(new Set(['a', 'b']));
    expect(third).toBe(first);
  });

  it('still skips faded trains', () => {
    const out: { id: string; x: number; y: number; rank: number }[] = [];
    expect(fillCandidates([{ ...ic('x', 0), alpha: 0.04 }], project, out, true)).toBe(0);
  });
});

describe('Vehicles at the models level', () => {
  it('hands deck the same mesh objects on consecutive updates, and fades the glass with the body', () => {
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }), documentElement: {} });
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    const M = 111195.0802;
    const vs = [{ ...train([[6, 46], [6, 46 + 1000 / M]], 500), alpha: 0.5 } as Vehicle];
    const vehicles = new Vehicles({ addControl: () => {} } as never);
    vehicles.update(vs, 16, null);
    vehicles.update(vs, 16, null);
    vi.unstubAllGlobals();
    const [one, two] = given.slice(-2).map((g) => new Map(g.layers.map((l) => [l.id, l.props])));
    const meshIds = [...one.keys()].filter((id) => /^(body|glass)-/.test(id));
    expect(meshIds.sort()).toEqual(['body-railcar-head', 'body-railcar-middle', 'body-railcar-tail', 'glass-railcar-head', 'glass-railcar-middle', 'glass-railcar-tail']);
    for (const id of meshIds) expect(two.get(id)!.mesh).toBe(one.get(id)!.mesh);
    const colors = (id: string) => ((two.get(id)!.data as never) as { attributes: { getColor: { value: Uint8Array } } }).attributes.getColor.value;
    expect(colors('glass-railcar-middle')[3]).toBe(128);
    expect(colors('body-railcar-middle')[3]).toBe(128);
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
    const cars = new CarBuffers();
    cars.fill([train(north, 500)], 'railcar'); // 8 cars: head, 6 middle, tail
    const lamps = new Headlights();
    lamps.addCars(cars);
    expect(lamps.count).toBe(2);
    const noseLat = 46 + (500 + 107.5 - 13 + 13 + 0.2) / M_PER_DEG; // head centre + half a car + 0.2 m
    expect(lamps.positions[1]).toBeCloseTo(noseLat, 6);
    expect(lamps.positions[4]).toBeCloseTo(noseLat, 6);
    expect(lamps.positions[3] - lamps.positions[0]).toBeGreaterThan(0); // the pair spans the track, west lamp first
    expect(lamps.positions[3] - lamps.positions[0]).toBeCloseTo(1.6 / (M_PER_DEG * Math.cos((46 * Math.PI) / 180)), 7);
    expect(lamps.colors[3]).toBe(255);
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
    const vehicles = new Vehicles({ addControl: () => {}, getCenter } as never);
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
    expect(sunLight.intensity).toBeCloseTo(1.25, 6);
    vehicles.setSun(noon + 20_000, centre.lng, centre.lat); // same minute: untouched even if the light were changed
    sunLight.intensity = 0.123;
    vehicles.setSun(noon + 40_000, centre.lng, centre.lat);
    expect(sunLight.intensity).toBe(0.123);
    vehicles.setSun(noon + 60_000 * 600, centre.lng, centre.lat); // ten hours later: night
    expect(sunLight.intensity).toBe(0);
    expect(ambientLight.intensity).toBeCloseTo(1.12, 6);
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
    expect(lights.sunLight.intensity).toBeCloseTo(1.25, 6);
    expect(lights.ambientLight.intensity).toBeCloseTo(day.ambient, 6);
    vehicles.setSun(noon + 60_000 * 600, centre.lng, centre.lat); // deep night, sun below -6
    const night = brightness(-30);
    expect(night.fill).toBeCloseTo(0.35, 6);
    expect(lights.fillLight.intensity).toBeCloseTo(night.fill, 6);
    expect(lights.sunLight.intensity).toBe(0);
    expect(lights.ambientLight.intensity).toBeCloseTo(1.12, 6);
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
    expect(lights.sunLight.intensity).toBeCloseTo(1.25, 6);
    lights.sunLight.intensity = 0.123;
    centre.lat -= 1.5;
    vehicles.setSun(noon, centre.lng, centre.lat);
    expect(lights.sunLight.intensity).toBeCloseTo(1.25, 6);
  });
});
