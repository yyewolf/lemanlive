import { describe, expect, it } from 'vitest';
import { offset } from './geo';

describe('geo', () => {
  it('offset scales longitude by latitude', () => {
    const o = new Float32Array(2);
    offset(6.6, 46.5, 90, 100, 0, o, 0);
    expect(o[0]).toBeCloseTo(6.6 + 0.0013064784, 6);
    expect(o[1]).toBeCloseTo(46.5, 6);
    offset(6.6, 46.5, 0, 0, 100, o, 0); // right of north-facing = east
    expect(o[0]).toBeCloseTo(6.6013064784, 6);
  });
});
