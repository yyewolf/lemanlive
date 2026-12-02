import { describe, expect, it } from 'vitest';
import { Follow } from './follow';

describe('Follow', () => {
  it('gesture ends follow before next frame', () => {
    const f = new Follow(() => false);
    f.start('a');
    expect(f.frame({ id: 'a', lon: 6, lat: 46 })).toEqual({ kind: 'ease', lon: 6, lat: 46, ms: 600 });
    expect(f.frame({ id: 'a', lon: 6.1, lat: 46 })).toEqual({ kind: 'jump', lon: 6.1, lat: 46 });
    f.userGesture();
    expect(f.frame({ id: 'a', lon: 6.2, lat: 46 })).toBeNull();
    expect(f.following()).toBeNull();
  });
  it('reduced motion never eases', () => {
    const f = new Follow(() => true);
    f.start('a');
    expect(f.frame({ id: 'a', lon: 6, lat: 46 })).toEqual({ kind: 'jump', lon: 6, lat: 46 });
  });
  it('vehicle gone stops follow', () => {
    const f = new Follow(() => false);
    f.start('a');
    expect(f.frame(undefined)).toBeNull();
    expect(f.following()).toBeNull();
  });
  it('does nothing when not following', () => {
    const f = new Follow(() => false);
    expect(f.frame({ id: 'a', lon: 6, lat: 46 })).toBeNull();
  });
  it('ignores a vehicle other than the followed one', () => {
    const f = new Follow(() => false);
    f.start('a');
    expect(f.frame({ id: 'b', lon: 6, lat: 46 })).toBeNull();
    expect(f.following()).toBeNull();
  });
  it('eases again after a restart', () => {
    const f = new Follow(() => false);
    f.start('a');
    f.frame({ id: 'a', lon: 6, lat: 46 });
    f.stop();
    f.start('a');
    expect(f.frame({ id: 'a', lon: 6, lat: 46 })?.kind).toBe('ease');
  });
});
