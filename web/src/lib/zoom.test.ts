import { describe, expect, it } from 'vitest';
import { levelFor } from './zoom';

describe('levelFor', () => {
  it('uses thresholds with hysteresis', () => {
    expect(levelFor(11.9, null)).toBe('dots');
    expect(levelFor(12, null)).toBe('shapes');
    expect(levelFor(16, null)).toBe('models');
    expect(levelFor(15.9, null)).toBe('shapes');
    expect(levelFor(11.9, 'shapes')).toBe('shapes'); // within 0.15 below
    expect(levelFor(11.84, 'shapes')).toBe('dots');
    expect(levelFor(16.1, 'shapes')).toBe('shapes');
    expect(levelFor(16.16, 'shapes')).toBe('models');
  });
  it('does not flicker around a threshold', () => {
    expect(levelFor(12.1, 'dots')).toBe('dots');
    expect(levelFor(12.16, 'dots')).toBe('shapes');
    expect(levelFor(15.9, 'models')).toBe('models');
    expect(levelFor(15.84, 'models')).toBe('shapes');
  });
  it('can jump several levels', () => {
    expect(levelFor(16.2, 'dots')).toBe('models');
    expect(levelFor(5, 'models')).toBe('dots');
  });
});

import { dotScale } from './zoom';

describe('dotScale', () => {
  it('shrinks dots and drops their glow far out, and is full size where shapes take over', () => {
    expect(dotScale(4)).toEqual({ core: 0.35, glow: 1 });
    expect(dotScale(12)).toEqual({ core: 1, glow: 2 });
    const mid = dotScale(10);
    expect(mid.core).toBeGreaterThan(0.35);
    expect(mid.core).toBeLessThan(1);
    expect(mid.glow).toBeGreaterThan(1);
    expect(mid.glow).toBeLessThan(2);
  });
});
