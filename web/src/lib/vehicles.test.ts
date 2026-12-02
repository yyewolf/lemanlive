import { describe, expect, it } from 'vitest';
import type { Vehicle } from './live';
import { makePath } from './path';
import { CarBuffers, VehicleBuffers } from './vehicles';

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
