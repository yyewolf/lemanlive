import { describe, expect, it } from 'vitest';
import type { Vehicle } from './live';
import { Drawn, nearScale, STILL_PX } from './pace';

const v = (id: string, lon: number, lat = 46, alpha = 1): Vehicle => ({ id, lon, lat, alpha }) as Vehicle;
// one pixel per 0.001 degree both ways: positions below read as pixels
const PX = 1000;
const px = (n: number) => n / PX;

describe('Drawn', () => {
  it('nothing recorded yet: everything differs', () => {
    expect(new Drawn().differs([], PX, PX, STILL_PX)).toBe(true);
  });

  it('the same vehicles where they were drawn do not differ', () => {
    const d = new Drawn();
    const vs = [v('a', 6), v('b', 6.1)];
    d.record(vs);
    expect(d.differs(vs, PX, PX, STILL_PX)).toBe(false);
  });

  it('a vehicle differs once it is more than the limit from where it was drawn, east or north', () => {
    const d = new Drawn();
    const a = v('a', 6);
    const b = v('b', 6.1);
    d.record([a, b]);
    b.lon = 6.1 + px(0.29);
    expect(d.differs([a, b], PX, PX, 0.3)).toBe(false);
    b.lon = 6.1 + px(0.31);
    expect(d.differs([a, b], PX, PX, 0.3)).toBe(true);
    b.lon = 6.1;
    b.lat = 46 - px(0.31);
    expect(d.differs([a, b], PX, PX, 0.3)).toBe(true);
    b.lat = 46 + px(0.2);
    b.lon = 6.1 + px(0.2); // 0.28 px along the diagonal
    expect(d.differs([a, b], PX, PX, 0.3)).toBe(false);
    b.lon = 6.1 + px(0.25); // 0.32 px
    expect(d.differs([a, b], PX, PX, 0.3)).toBe(true);
  });

  it('counts the pixels of each axis with its own scale', () => {
    const d = new Drawn();
    const a = v('a', 6);
    d.record([a]);
    a.lat = 46 + px(0.2);
    expect(d.differs([a], PX, PX, 0.3)).toBe(false);
    expect(d.differs([a], PX, 2 * PX, 0.3)).toBe(true); // a degree north is twice as many pixels
  });

  it('measures from where the vehicle was drawn, not from the last look: slow drift adds up', () => {
    const d = new Drawn();
    const a = v('a', 6);
    d.record([a]);
    a.lon = 6 + px(0.2);
    expect(d.differs([a], PX, PX, 0.3)).toBe(false);
    a.lon = 6 + px(0.4);
    expect(d.differs([a], PX, PX, 0.3)).toBe(true);
    d.record([a]);
    expect(d.differs([a], PX, PX, 0.3)).toBe(false);
  });

  it('another count, another vehicle object or another alpha differs', () => {
    const d = new Drawn();
    const a = v('a', 6);
    const b = v('b', 6.1);
    d.record([a, b]);
    expect(d.differs([a], PX, PX, 0.3)).toBe(true);
    expect(d.differs([a, b, v('c', 6.2)], PX, PX, 0.3)).toBe(true);
    expect(d.differs([a, { ...b }], PX, PX, 0.3)).toBe(true); // a re-added trip is a new object, at the same place
    expect(d.differs([b, a], PX, PX, 0.3)).toBe(true);
    b.alpha = 0.99;
    expect(d.differs([a, b], PX, PX, 0.3)).toBe(true);
  });

  it('keeps what it recorded when the caller rewrites its list', () => {
    const d = new Drawn();
    const a = v('a', 6);
    const list = [a];
    d.record(list);
    list.length = 0;
    expect(d.differs(list, PX, PX, 0.3)).toBe(true);
    expect(d.differs([a], PX, PX, 0.3)).toBe(false);
  });

  it('grows and shrinks with the list', () => {
    const d = new Drawn();
    const many = Array.from({ length: 1000 }, (_, i) => v(`v${i}`, 6 + i / 1000));
    d.record(many);
    expect(d.differs(many, PX, PX, 0.3)).toBe(false);
    many[999].lon += px(1);
    expect(d.differs(many, PX, PX, 0.3)).toBe(true);
    d.record(many.slice(0, 3));
    expect(d.differs(many.slice(0, 3), PX, PX, 0.3)).toBe(false);
  });
});

describe('nearScale', () => {
  it('is 1 seen from straight above and grows with the pitch', () => {
    expect(nearScale(0)).toBe(1);
    expect(nearScale(50)).toBeCloseTo(1.397, 2);
    expect(nearScale(60)).toBeCloseTo(1.577, 2);
    expect(nearScale(85)).toBeGreaterThan(nearScale(60));
  });

  it('matches the projection at the bottom edge of the screen', async () => {
    // a metre of ground at the bottom middle of a pitched screen, against one at the centre
    const { ScreenProjector } = await import('./screen');
    const p = new ScreenProjector();
    const [w, h] = [1000, 800];
    for (const pitch of [20, 50, 60, 75]) {
      p.setView(6, 46, 14, 0, pitch, w, h);
      // walk south from the centre until the bottom edge
      let lat = 46;
      while (p.project(6, lat) && p.y < h) lat -= 0.00005;
      const x0 = (p.project(6, lat), p.x);
      const x1 = (p.project(6.0001, lat), p.x);
      p.project(6, 46);
      const c0 = p.x;
      p.project(6.0001, 46);
      // the latitude itself changes the scale by under 0.1 % here
      expect((x1 - x0) / (p.x - c0), `pitch ${pitch}`).toBeCloseTo(nearScale(pitch), 1);
    }
  });
});
