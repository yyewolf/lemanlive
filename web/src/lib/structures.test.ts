import { describe, expect, it } from 'vitest';
import { makePath } from './path';
import { BRIDGE, GHOST, PORTAL_M, spanAt, trackZ, TUNNEL, tunnelOpacity, type Structs } from './structures';

const M_PER_DEG = 111195.0802;
const S: Structs = [
  [100, 400, TUNNEL],
  [600, 700, BRIDGE],
];

describe('spanAt', () => {
  it('finds the span holding a distance, ends included', () => {
    expect(spanAt(S, 50)).toBe(-1);
    expect(spanAt(S, 100)).toBe(0);
    expect(spanAt(S, 400)).toBe(0);
    expect(spanAt(S, 500)).toBe(-1);
    expect(spanAt(S, 650)).toBe(1);
    expect(spanAt(S, 900)).toBe(-1);
    expect(spanAt(undefined, 650)).toBe(-1);
  });
});

describe('tunnelOpacity', () => {
  it('is solid outside tunnels and on bridges, faint deep in a tunnel, eased at the portals', () => {
    expect(tunnelOpacity(S, 50)).toBe(1);
    expect(tunnelOpacity(S, 650)).toBe(1);
    expect(tunnelOpacity(S, 100)).toBe(1);
    expect(tunnelOpacity(S, 250)).toBeCloseTo(GHOST, 9);
    expect(tunnelOpacity(S, 100 + PORTAL_M / 2)).toBeCloseTo((1 + GHOST) / 2, 9);
    expect(tunnelOpacity(S, 400 - PORTAL_M / 2)).toBeCloseTo((1 + GHOST) / 2, 9);
  });
});

describe('trackZ', () => {
  // a path 1 km north; the ground is a hill peaking 300 m high at 250 m
  const geom = makePath([[6, 46], [6, 46 + 1000 / M_PER_DEG]]);
  const ground = (_: number, lat: number) => {
    const n = (lat - 46) * M_PER_DEG;
    return 500 + Math.max(0, 300 - 2 * Math.abs(n - 250));
  };

  it('is the ground off structures', () => {
    expect(trackZ(geom, S, 500, ground)).toBeCloseTo(500, 6);
    expect(trackZ(geom, undefined, 250, ground)).toBeCloseTo(800, 3);
  });

  it('runs straight from portal to portal under the hill', () => {
    // portals at 100 m (ground 500 + 0) and 400 m (500 + 0): level at 500 through the hill
    expect(trackZ(geom, S, 250, ground)).toBeCloseTo(500, 3);
    const tilted: Structs = [[200, 300, TUNNEL]]; // portals at 700 and 700: still level
    expect(trackZ(geom, tilted, 250, ground)).toBeCloseTo(700, 3);
    const climbing: Structs = [[150, 250, TUNNEL]]; // portals at 600 and 800
    expect(trackZ(geom, climbing, 200, ground)).toBeCloseTo(700, 3);
  });
});
