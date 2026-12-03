import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CameraEases, DOUBLE_TAP_MS, DoubleTap, Follow, PENDING_FOLLOW_MS, PendingFollow, endsFollow, findVehicle, followOffset, viewSender } from './follow';

const here = () => ({ lon: 6, lat: 46 });

describe('Follow', () => {
  it('eases from where the camera is to the vehicle, then follows it', () => {
    const f = new Follow(() => false);
    f.start('a');
    expect(f.frame({ id: 'a', lon: 6.1, lat: 46.2 }, here, 1000)).toEqual({ kind: 'jump', lon: 6, lat: 46 });
    const mid = f.frame({ id: 'a', lon: 6.1, lat: 46.2 }, here, 1300)!;
    expect(mid.lon).toBeCloseTo(6 + 0.1 * 0.875, 12); // easeOut cubic at p = 0.5
    expect(mid.lat).toBeCloseTo(46 + 0.2 * 0.875, 12);
    expect(f.frame({ id: 'a', lon: 6.1, lat: 46.2 }, here, 1600)).toEqual({ kind: 'jump', lon: 6.1, lat: 46.2 });
    expect(f.frame({ id: 'a', lon: 6.3, lat: 46.2 }, here, 1700)).toEqual({ kind: 'jump', lon: 6.3, lat: 46.2 });
  });
  it('has no step when the ease ends on a moving vehicle', () => {
    const speed = 0.0001 / 16; // degrees per ms
    const at = (t: number) => ({ id: 'a', lon: 6.01 + speed * t, lat: 46 });
    const f = new Follow(() => false);
    f.start('a');
    let last = f.frame(at(0), here, 0)!;
    let frameStep = 0;
    for (let t = 16; t < 600; t += 16) {
      const c = f.frame(at(t), here, t)!;
      last = c;
      frameStep = t;
    }
    const first = f.frame(at(frameStep + 16), here, frameStep + 16)!;
    expect(first.lon - last.lon).toBeLessThanOrEqual(0.0001 + 1e-7);
    expect(first.lon - last.lon).toBeGreaterThan(0);
  });
  it('gesture ends follow before next frame', () => {
    const f = new Follow(() => false);
    f.start('a');
    f.frame({ id: 'a', lon: 6, lat: 46 }, here, 0);
    f.userGesture();
    expect(f.frame({ id: 'a', lon: 6.2, lat: 46 }, here, 16)).toBeNull();
    expect(f.following()).toBeNull();
  });
  it('reduced motion jumps straight to the vehicle', () => {
    const f = new Follow(() => true);
    f.start('a');
    expect(f.frame({ id: 'a', lon: 6.1, lat: 46.2 }, here, 0)).toEqual({ kind: 'jump', lon: 6.1, lat: 46.2 });
  });
  it('vehicle gone stops follow', () => {
    const f = new Follow(() => false);
    f.start('a');
    expect(f.frame(undefined, here, 0)).toBeNull();
    expect(f.following()).toBeNull();
  });
  it('does nothing when not following', () => {
    expect(new Follow(() => false).frame({ id: 'a', lon: 6, lat: 46 }, here, 0)).toBeNull();
  });
  it('ignores a vehicle other than the followed one', () => {
    const f = new Follow(() => false);
    f.start('a');
    expect(f.frame({ id: 'b', lon: 6, lat: 46 }, here, 0)).toBeNull();
    expect(f.following()).toBeNull();
  });
  it('eases again after a restart', () => {
    const f = new Follow(() => false);
    f.start('a');
    f.frame({ id: 'a', lon: 6.1, lat: 46 }, here, 0);
    f.stop();
    f.start('a');
    expect(f.frame({ id: 'a', lon: 6.1, lat: 46 }, here, 5000)).toEqual({ kind: 'jump', lon: 6, lat: 46 });
  });
});

describe('followOffset', () => {
  const view = { w: 375, h: 740 };
  it('is zero without a panel', () => expect(followOffset(view, null)).toEqual({ x: 0, y: 0 }));
  it('centres above a bottom sheet', () => {
    expect(followOffset(view, { left: 0, top: 500, right: 375, bottom: 700 })).toEqual({ x: 0, y: 250 - 370 });
  });
  it('centres left of a side drawer', () => {
    expect(followOffset({ w: 1280, h: 720 }, { left: 1020, top: 82, right: 1280, bottom: 278 })).toEqual({
      x: 510 - 640,
      y: 0,
    });
  });
  it('clamps a panel that overflows the view', () => {
    expect(followOffset(view, { left: 0, top: -5, right: 375, bottom: 700 })).toEqual({ x: 0, y: -370 });
  });
});

describe('findVehicle', () => {
  it('finds by id', () => {
    const a = { id: 'a' };
    expect(findVehicle([{ id: 'b' }, a], 'a')).toBe(a);
    expect(findVehicle([a], 'z')).toBeUndefined();
  });
});

describe('viewSender', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it('sends at once when not following', () => {
    const send = vi.fn();
    const s = viewSender(send, () => false);
    s.moved();
    s.moved();
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('while following sends at most once a second, with a trailing send', () => {
    const send = vi.fn();
    const s = viewSender(send, () => true);
    s.moved();
    expect(send).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(300);
    s.moved();
    s.moved();
    expect(send).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(699);
    expect(send).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(send).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(5000);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('cancel drops the trailing send', () => {
    const send = vi.fn();
    const s = viewSender(send, () => true);
    s.moved();
    s.moved();
    s.cancel();
    vi.advanceTimersByTime(2000);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('PendingFollow', () => {
  it('is 10 s', () => expect(PENDING_FOLLOW_MS).toBe(10_000));
  it('starts when the vehicle is drawn in time, once', () => {
    const p = new PendingFollow();
    p.arm('a', 1000);
    expect(p.armed()).toBe(true);
    expect(p.poll(5000, () => false)).toBeNull();
    expect(p.armed()).toBe(true);
    expect(p.poll(1000 + 9900, (id) => id === 'a')).toBe('a');
    expect(p.armed()).toBe(false);
    expect(p.poll(1000 + 9950, () => true)).toBeNull();
  });
  it('expires at 10 s without looking for the vehicle', () => {
    const p = new PendingFollow();
    p.arm('a', 1000);
    let looked = false;
    expect(
      p.poll(1000 + 10_100, () => (looked = true)),
    ).toBeNull();
    expect(looked).toBe(false);
    expect(p.armed()).toBe(false);
  });
  it('a gesture, a selection change or a close cancels it', () => {
    const p = new PendingFollow();
    p.arm('a', 0);
    p.cancel();
    expect(p.armed()).toBe(false);
    expect(p.poll(1, () => true)).toBeNull();
  });
  it('reports whether it was armed when cancelled, and what it waits for', () => {
    const p = new PendingFollow();
    expect(p.cancel()).toBe(false);
    p.arm('a', 0);
    expect(p.id()).toBe('a');
    expect(p.cancel()).toBe(true);
    expect(p.id()).toBeNull();
  });
});

describe('DoubleTap', () => {
  it('a second press on the vehicle just picked completes a double tap, once', () => {
    const d = new DoubleTap();
    d.picked('a', 100, 100, 1000);
    expect(d.pending(104, 97, 1200, 16)).toBe('a');
    expect(d.take(104, 97, 1200, 16)).toBe('a');
    expect(d.take(104, 97, 1300, 16)).toBeNull(); // a third press starts over
  });
  it('is not a double tap when slow, far away, or after a pick of nothing', () => {
    const d = new DoubleTap();
    d.picked('a', 100, 100, 1000);
    expect(d.pending(100, 100, 1000 + DOUBLE_TAP_MS + 1, 16)).toBeNull();
    expect(d.pending(100, 117, 1100, 16)).toBeNull();
    d.picked(null, 100, 100, 2000);
    expect(d.take(100, 100, 2100, 16)).toBeNull();
    expect(new DoubleTap().take(0, 0, 0, 16)).toBeNull();
  });
});

describe('endsFollow', () => {
  it('a pan with the mouse or one finger ends follow', () => {
    expect(endsFollow('dragstart', { type: 'mousemove' })).toBe(true);
    expect(endsFollow('dragstart', { type: 'touchmove', touches: { length: 1 } })).toBe(true);
  });
  it('rotating, tilting and zooming keep it', () => {
    for (const type of ['rotatestart', 'pitchstart', 'zoomstart', 'wheel']) expect(endsFollow(type, { type: 'mousemove' })).toBe(false);
    expect(endsFollow('movestart', { type: 'mousemove' })).toBe(false); // every gesture starts a move
    // two fingers twisting or pinching also drag the map a little
    expect(endsFollow('dragstart', { type: 'touchmove', touches: { length: 2 } })).toBe(false);
  });
  it('an arrow key pans and ends follow; with shift it rotates and does not', () => {
    expect(endsFollow('movestart', { type: 'keydown', key: 'ArrowLeft', shiftKey: false })).toBe(true);
    expect(endsFollow('movestart', { type: 'keydown', key: 'ArrowUp', shiftKey: true })).toBe(false);
    expect(endsFollow('movestart', { type: 'keydown', key: '+', shiftKey: false })).toBe(false);
  });
});

describe('CameraEases', () => {
  it('an animation from a key or a button is running until its axis ends', () => {
    const c = new CameraEases();
    expect(c.running()).toBe(false);
    c.started('rotate', { type: 'keydown', key: 'ArrowLeft' });
    c.started('zoom', undefined); // the zoom button
    expect(c.running()).toBe(true);
    c.ended('rotate');
    expect(c.running()).toBe(true);
    c.ended('zoom');
    expect(c.running()).toBe(false);
  });
  it('a double click zooms with an animation too', () => {
    const c = new CameraEases();
    c.started('zoom', { type: 'dblclick' });
    expect(c.running()).toBe(true);
  });
  it('a drag, a pinch or the wheel moves the camera itself: nothing to wait for', () => {
    const c = new CameraEases();
    for (const type of ['mousemove', 'touchmove', 'wheel']) c.started('rotate', { type });
    expect(c.running()).toBe(false);
  });
});

describe('Follow.resume', () => {
  it('eases back onto the vehicle from where the camera was left', () => {
    const f = new Follow(() => false);
    f.start('a');
    f.frame({ id: 'a', lon: 6.1, lat: 46 }, here, 0);
    expect(f.frame({ id: 'a', lon: 6.1, lat: 46 }, here, 700)).toEqual({ kind: 'jump', lon: 6.1, lat: 46 });
    f.resume();
    const left = () => ({ lon: 6.2, lat: 46 });
    expect(f.frame({ id: 'a', lon: 6.1, lat: 46 }, left, 1000)).toEqual({ kind: 'jump', lon: 6.2, lat: 46 });
    expect(f.frame({ id: 'a', lon: 6.1, lat: 46 }, left, 1600)).toEqual({ kind: 'jump', lon: 6.1, lat: 46 });
  });
});
