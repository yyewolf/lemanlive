import { describe, expect, it } from 'vitest';
import type { Vehicle } from './live';
import { VehicleBuffers } from './vehicles';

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
