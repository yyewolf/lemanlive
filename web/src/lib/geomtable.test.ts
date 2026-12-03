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

  const pts = (s: string) => (s === A ? [[6.1, 46.2], [6.2, 46.2]] : [[6.1, 46.2], [6.1, 46.3]]) as [number, number][];

  it('takes over the geometry of the same encoded path from the table before it, whatever its index', () => {
    const decode = vi.fn(pts);
    const first = new GeomTable([A, B], decode);
    const a = first.geomFor(dto({ pathRef: 0 }));
    const b = first.geomFor(dto({ pathRef: 1 }));
    const second = new GeomTable([B, A], decode, first);
    expect(second.geomFor(dto({ pathRef: 0 }))).toBe(b);
    expect(second.geomFor(dto({ pathRef: 1 }))).toBe(a);
    expect(decode).toHaveBeenCalledTimes(2);
  });

  it('keeps only the paths of the newest response: one that was absent is built again', () => {
    const decode = vi.fn(pts);
    const first = new GeomTable([A, B], decode);
    const a = first.geomFor(dto({ pathRef: 0 }));
    first.geomFor(dto({ pathRef: 1 }));
    const second = new GeomTable([A], decode, first);
    const third = new GeomTable([A, B], decode, second);
    expect(third.geomFor(dto({ pathRef: 0 }))).toBe(a);
    expect(decode).toHaveBeenCalledTimes(2);
    third.geomFor(dto({ pathRef: 1 }));
    expect(decode).toHaveBeenCalledTimes(3); // B was dropped with the response that did not have it
  });

  it('builds a path the earlier table had listed but never built, and passes it on', () => {
    const decode = vi.fn(pts);
    const first = new GeomTable([A], decode); // nothing asked for
    const second = new GeomTable([A], decode, first);
    const a = second.geomFor(dto({ pathRef: 0 }));
    expect(new GeomTable([A], decode, second).geomFor(dto({ pathRef: 0 }))).toBe(a);
    expect(decode).toHaveBeenCalledTimes(1);
  });
});
