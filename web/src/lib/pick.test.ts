import { describe, expect, it } from 'vitest';
import { candidatesFrom, pickNearest } from './pick';

describe('pickNearest', () => {
  it('cycles overlapping candidates', () => {
    const c = [
      { id: 'bus', x: 101, y: 100, rank: 6 },
      { id: 'ic', x: 102, y: 100, rank: 0 },
      { id: 'far', x: 140, y: 100, rank: 0 },
    ];
    expect(pickNearest(c, 100, 100, 16)).toBe('ic'); // tie within 4 px: rail wins
    expect(pickNearest(c, 100, 100, 16, { id: 'ic', x: 100, y: 100 })).toBe('bus'); // same spot again: next
    expect(pickNearest(c, 100, 100, 16, { id: 'bus', x: 100, y: 100 })).toBe('ic'); // wraps
    expect(pickNearest(c, 100, 130, 16)).toBeNull();
    expect(pickNearest(c, 130, 100, 16)).toBe('far');
  });

  it('starts over when the tap moved away from the last one', () => {
    const c = [
      { id: 'a', x: 100, y: 100, rank: 0 },
      { id: 'b', x: 110, y: 100, rank: 0 },
    ];
    expect(pickNearest(c, 108, 100, 16, { id: 'b', x: 100, y: 100 })).toBe('b');
  });

  it('prefers a nearer low-rank vehicle over a farther rail one outside the tie', () => {
    const c = [
      { id: 'rail', x: 110, y: 100, rank: 0 },
      { id: 'bus', x: 101, y: 100, rank: 6 },
    ];
    expect(pickNearest(c, 100, 100, 16)).toBe('bus');
  });

  it('honours the radius boundary', () => {
    const c = [{ id: 'a', x: 116, y: 100, rank: 0 }];
    expect(pickNearest(c, 100, 100, 16)).toBe('a');
    expect(pickNearest([{ id: 'a', x: 116.01, y: 100, rank: 0 }], 100, 100, 16)).toBeNull();
  });

  it('breaks equal rank and distance by id', () => {
    const c = [
      { id: 'b', x: 100, y: 101, rank: 2 },
      { id: 'a', x: 101, y: 100, rank: 2 },
    ];
    expect(pickNearest(c, 100, 100, 16)).toBe('a');
  });

  it('cycles past the tie group into the rest of the radius, then wraps', () => {
    const c = [
      { id: 'ic', x: 100, y: 100, rank: 0 },
      { id: 'bus', x: 101, y: 100, rank: 6 },
      { id: 'out', x: 112, y: 100, rank: 0 },
    ];
    const tap = (id: string) => pickNearest(c, 100, 100, 16, { id, x: 100, y: 100 });
    expect(pickNearest(c, 100, 100, 16)).toBe('ic');
    expect(tap('ic')).toBe('bus');
    expect(tap('bus')).toBe('out');
    expect(tap('out')).toBe('ic');
  });
});

describe('candidatesFrom', () => {
  it('skips faded vehicles and ranks by mode', () => {
    const v = (id: string, alpha: number, mode: 'rail' | 'bus') => ({ id, lon: 1, lat: 2, mode, alpha });
    const out = candidatesFrom([v('a', 1, 'rail'), v('b', 0, 'bus'), v('c', 0.04, 'bus'), v('d', 0.5, 'bus')], (lon, lat) => ({ x: lon, y: lat }));
    expect(out).toEqual([
      { id: 'a', x: 1, y: 2, rank: 0 },
      { id: 'd', x: 1, y: 2, rank: 6 },
    ]);
  });
});
