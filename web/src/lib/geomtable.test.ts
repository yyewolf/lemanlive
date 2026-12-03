import { describe, expect, it, vi } from 'vitest';
import { GeomTable } from './geomtable';
import type { TripDTO } from './api';

const A = '_m~xG_lfd@?_pR'; // (6.1, 46.2) -> (6.2, 46.2)
const B = '_m~xG_lfd@_pR?'; // north instead of east
const dto = (over: Partial<TripDTO>): TripDTO => ({ id: 'x', ...over }) as TripDTO;

describe('GeomTable', () => {
  it('decodes each referenced path once and shares the geometry between its trips', () => {
    const decode = vi.fn((s: string) => (s === A ? [[6.1, 46.2], [6.2, 46.2]] : [[6.1, 46.2], [6.1, 46.3]]) as [number, number][]);
    const table = new GeomTable([A, B], decode);
    const a1 = table.geomFor(dto({ pathRef: 0 }));
    const a2 = table.geomFor(dto({ pathRef: 0 }));
    const b = table.geomFor(dto({ pathRef: 1 }));
    expect(a2).toBe(a1);
    expect(b).not.toBe(a1);
    expect(decode).toHaveBeenCalledTimes(2);
    expect(a1.length).toBeGreaterThan(7000);
    expect(b.length).toBeGreaterThan(11000);
  });

  it('prefers an inline path, decoded for that trip alone', () => {
    const decode = vi.fn((s: string) => (s === A ? [[6.1, 46.2], [6.2, 46.2]] : [[6.1, 46.2], [6.1, 46.3]]) as [number, number][]);
    const table = new GeomTable([A], decode);
    const inline1 = table.geomFor(dto({ path: B, pathRef: 0 }));
    const inline2 = table.geomFor(dto({ path: B, pathRef: 0 }));
    expect(inline1).not.toBe(inline2);
    expect(inline1.length).toBeGreaterThan(11000); // B, not paths[0]
    expect(decode).toHaveBeenCalledTimes(2);
  });

  it('is an empty path for an out-of-range reference or no table', () => {
    expect(new GeomTable([A]).geomFor(dto({ pathRef: 5 })).length).toBe(0);
    expect(new GeomTable(undefined).geomFor(dto({ pathRef: 0 })).length).toBe(0);
    expect(new GeomTable(undefined).geomFor(dto({ path: A })).length).toBeGreaterThan(7000);
  });
});
