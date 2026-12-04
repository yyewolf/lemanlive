import { describe, expect, it } from 'vitest';
import { boxDistance, distanceTo, pickNearest } from './pick';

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

describe('segment candidates (the body of a train)', () => {
  const body = (id: string, y: number, rank = 0) => ({ id, x: 0, y, x2: 100, y2: y, rank });

  it('measures the distance to the nearest point of the segment', () => {
    const c = body('a', 0);
    expect(distanceTo(c, 50, 10)).toBe(10); // beside it
    expect(distanceTo(c, 50, 0)).toBe(0); // on it
    expect(distanceTo(c, -6, 8)).toBe(10); // beyond the start: to the end point
    expect(distanceTo(c, 103, 4)).toBe(5); // beyond the other end
    expect(distanceTo({ id: 'p', x: 3, y: 4, rank: 0 }, 0, 0)).toBe(5); // a point candidate
    expect(distanceTo({ id: 'z', x: 3, y: 4, x2: 3, y2: 4, rank: 0 }, 0, 0)).toBe(5); // a zero-length segment
    expect(distanceTo({ id: 'd', x: 0, y: 0, x2: 30, y2: 40, rank: 0 }, 40, 30)).toBeCloseTo(14, 9); // (40,30) projects to (28.8,38.4) on the 3-4-5 line
  });

  it('picks anywhere along the body, not only near its ends', () => {
    const c = [body('a', 0)];
    expect(pickNearest(c, 50, 0, 16)).toBe('a'); // 50 px from either end
    expect(pickNearest(c, 50, 16, 16)).toBe('a');
    expect(pickNearest(c, 50, 17, 16)).toBeNull();
    expect(pickNearest(c, 50, 17, 28)).toBe('a'); // touch
    expect(pickNearest(c, 50, 28, 28)).toBe('a');
    expect(pickNearest(c, 50, 28.5, 28)).toBeNull();
  });

  it('two parallel bodies 12 px apart: the nearer wins', () => {
    const c = [body('a', 0), body('b', 12)];
    expect(pickNearest(c, 50, 3, 16)).toBe('a'); // 3 and 9 px
    expect(pickNearest(c, 50, 9, 16)).toBe('b'); // 9 and 3 px
    expect(pickNearest(c, 50, 6, 16, undefined)).toBe('a'); // within the 4 px tie, equal rank: the id
  });

  it('a body counts once however many of its segments are near, and cycles with a neighbour', () => {
    const c = [
      { id: 'a', x: 0, y: 0, x2: 50, y2: 0, rank: 0 },
      { id: 'a', x: 50, y: 0, x2: 100, y2: 0, rank: 0 },
      body('b', 5),
    ];
    const tap = { id: 'a', x: 50, y: 0 };
    expect(pickNearest(c, 50, 0, 16)).toBe('a');
    expect(pickNearest(c, 50, 0, 16, tap)).toBe('b');
    expect(pickNearest(c, 50, 0, 16, { id: 'b', x: 50, y: 0 })).toBe('a');
  });

  it('a wide body is hit anywhere within half its drawn width, whatever the base radius', () => {
    const wide = [{ id: 'boat', x: 100, y: 130, rank: 1, reach: 40 }];
    expect(pickNearest(wide, 100, 100, 16)).toBe('boat'); // 30 px from the centreline, reach 40
    expect(pickNearest(wide, 100, 89.9, 16)).toBeNull(); // 40.1 px
    expect(pickNearest(wide, 100, 90, 16)).toBe('boat'); // 40 px
    expect(pickNearest([{ id: 'a', x: 100, y: 130, rank: 0, reach: 3 }], 100, 100, 16)).toBeNull(); // a thin body keeps the base radius
  });
});

describe('label boxes', () => {
  // a label 40 x 18 px centred at (100, 80), and another vehicle's point at (130, 100)
  const label = { id: 'ic', x: 100, y: 80, hw: 20, hh: 9, rank: 0 };
  const other = { id: 'bus', x: 130, y: 100, rank: 6 };

  it('boxDistance is 0 inside the box and the distance to its edge outside', () => {
    expect(boxDistance(100, 80, 20, 9, 115, 85)).toBe(0);
    expect(boxDistance(100, 80, 20, 9, 125, 80)).toBe(5);
    expect(boxDistance(100, 80, 20, 9, 123, 93)).toBe(5);
  });

  it('a click anywhere on a label picks its vehicle, and near it within the radius', () => {
    expect(pickNearest([label], 118, 73, 20)).toBe('ic'); // its far corner
    expect(pickNearest([label], 135, 80, 20)).toBe('ic'); // 15 px off its edge
    expect(pickNearest([label], 145, 80, 20)).toBeNull();
  });

  it('the nearer of a label and a vehicle wins', () => {
    expect(pickNearest([label, other], 118, 86, 20)).toBe('ic'); // on the label
    expect(pickNearest([label, other], 129, 99, 20)).toBe('bus'); // on the bus, off the label
  });
});
