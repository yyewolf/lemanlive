import { describe, expect, it } from 'vitest';
import { levelFor } from './zoom';

describe('levelFor', () => {
  it('uses thresholds with hysteresis', () => {
    expect(levelFor(11.9, null)).toBe('dots');
    expect(levelFor(12, null)).toBe('shapes');
    expect(levelFor(15.5, null)).toBe('models');
    expect(levelFor(15.4, null)).toBe('shapes');
    expect(levelFor(11.9, 'shapes')).toBe('shapes'); // within 0.15 below
    expect(levelFor(11.84, 'shapes')).toBe('dots');
    expect(levelFor(15.6, 'shapes')).toBe('shapes');
    expect(levelFor(15.66, 'shapes')).toBe('models');
  });
  it('does not flicker around a threshold', () => {
    expect(levelFor(12.1, 'dots')).toBe('dots');
    expect(levelFor(12.16, 'dots')).toBe('shapes');
    expect(levelFor(15.4, 'models')).toBe('models');
    expect(levelFor(15.34, 'models')).toBe('shapes');
  });
  it('can jump several levels', () => {
    expect(levelFor(16, 'dots')).toBe('models');
    expect(levelFor(5, 'models')).toBe('dots');
  });
});
