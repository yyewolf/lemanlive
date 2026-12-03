import { describe, expect, it } from 'vitest';
import { ScreenProjector } from './screen';

// pixels per degree at zoom 17: a degree of longitude is world / 360; of latitude that over cos(lat) (mercator)
const PX_LON = (512 * 2 ** 17) / 360;
const PX_LAT = PX_LON / Math.cos((46 * Math.PI) / 180);

describe('ScreenProjector', () => {
  const p = new ScreenProjector();

  it('puts the centre in the middle of the screen', () => {
    p.setView(6.1, 46, 15, 30, 50, 1000, 800);
    expect(p.project(6.1, 46)).toBe(true);
    expect([p.x, p.y]).toEqual([500, 400]);
  });

  it('flat and north up: 100 m east is to the right, 100 m north is up, at the zoom scale', () => {
    p.setView(6.1, 46, 17, 0, 0, 1000, 800);
    p.project(6.1 + 0.001, 46);
    expect(p.x).toBeCloseTo(500 + 0.001 * PX_LON, 6);
    expect(p.y).toBeCloseTo(400, 6);
    p.project(6.1, 46 + 0.001);
    expect(p.x).toBeCloseTo(500, 6);
    expect(p.y).toBeCloseTo(400 - 0.001 * PX_LAT, 1);
  });

  it('turns with the bearing: with the map turned east up, a point to the north is on the left', () => {
    p.setView(6.1, 46, 17, 90, 0, 1000, 800);
    p.project(6.1, 46 + 0.001);
    expect(p.x).toBeCloseTo(500 - 0.001 * PX_LAT, 1);
    expect(p.y).toBeCloseTo(400, 1);
  });

  it('pitched: ahead is foreshortened and smaller, behind is larger', () => {
    p.setView(6.1, 46, 17, 0, 60, 1000, 800);
    const d = (0.5 * 800) / Math.tan(0.6435011087932844 / 2);
    p.project(6.1, 46 + 0.001);
    const up = 0.001 * PX_LAT;
    expect(p.y).toBeCloseTo(400 - (up * 0.5 * d) / (d + up * Math.sin(Math.PI / 3)), 1);
    const ahead = 400 - p.y;
    p.project(6.1, 46 - 0.001);
    expect(p.y - 400).toBeGreaterThan(ahead); // the near side spreads more
  });

  it('reports a point behind the camera', () => {
    p.setView(6.1, 46, 17, 0, 80, 1000, 800);
    expect(p.project(6.1, 46 - 5)).toBe(false);
  });
});
