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
});
