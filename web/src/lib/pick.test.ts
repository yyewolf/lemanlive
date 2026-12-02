import { describe, expect, it } from 'vitest';
import { pickNearest } from './pick';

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

describe('pickNearest with several points per vehicle', () => {
  it('counts a vehicle once', () => {
    const c = [
      { id: 'a', x: 100, y: 100, rank: 0 },
      { id: 'a', x: 101, y: 100, rank: 0 },
      { id: 'a', x: 102, y: 100, rank: 0 },
      { id: 'b', x: 103, y: 100, rank: 0 },
    ];
    expect(pickNearest(c, 100, 100, 16)).toBe('a');
    expect(pickNearest(c, 100, 100, 16, { id: 'a', x: 100, y: 100 })).toBe('b');
    expect(pickNearest(c, 100, 100, 16, { id: 'b', x: 100, y: 100 })).toBe('a');
  });
});
