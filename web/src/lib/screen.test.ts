import { describe, expect, it } from 'vitest';
import { ScreenProjector, zoomToHold } from './screen';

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

  it('relief, seen from straight above: a point higher than the centre is nearer the camera, so further from the middle', () => {
    p.setView(6.1, 46, 17, 0, 0, 1000, 800, 400);
    p.project(6.1 + 0.001, 46, 400);
    const level = p.x - 500;
    expect(level).toBeCloseTo(0.001 * PX_LON, 6); // at the centre's own height: as on a flat map
    p.project(6.1 + 0.001, 46); // no height given: the centre's
    expect(p.x - 500).toBeCloseTo(level, 9);
    const d = (0.5 * 800) / Math.tan(0.6435011087932844 / 2);
    const ppm = (512 * 2 ** 17) / (40075016.686 * Math.cos((46 * Math.PI) / 180));
    p.project(6.1 + 0.001, 46, 500);
    expect(p.x - 500).toBeCloseTo((level * d) / (d - 100 * ppm), 6);
    expect(p.y).toBeCloseTo(400, 6);
  });

  it('relief, pitched: a point above the centre of the view is drawn above it, by the sine of the pitch', () => {
    p.setView(6.1, 46, 17, 0, 60, 1000, 800, 400);
    const d = (0.5 * 800) / Math.tan(0.6435011087932844 / 2);
    const rise = (100 * (512 * 2 ** 17)) / (40075016.686 * Math.cos((46 * Math.PI) / 180)); // 100 m in pixels
    expect(p.project(6.1, 46, 500)).toBe(true);
    expect(p.x).toBeCloseTo(500, 6);
    expect(p.y).toBeCloseTo(400 - (rise * Math.sin(Math.PI / 3) * d) / (d - rise * 0.5), 6);
    // and one below it under it
    p.project(6.1, 46, 300);
    expect(p.y).toBeCloseTo(400 + (rise * Math.sin(Math.PI / 3) * d) / (d + rise * 0.5), 6);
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

describe('zoomToHold', () => {
  // a box about 0.1 deg wide and 0.06 deg high around (6.15, 46.2)
  const corners: [number, number][] = [
    [6.1, 46.17],
    [6.1, 46.23],
    [6.2, 46.17],
    [6.2, 46.23],
  ];
  const pad = { top: 40, right: 40, bottom: 40, left: 40 };
  const centre = { lng: 6.15, lat: 46.2 };
  const inside = (zoom: number, bearing: number, pitch: number, padding = pad) => {
    const p = new ScreenProjector();
    p.setView(centre.lng, centre.lat, zoom, bearing, pitch, 1000, 800);
    return corners.every(([lon, lat]) => p.project(lon, lat) && p.x >= padding.left && p.x <= 1000 - padding.right && p.y >= padding.top && p.y <= 800 - padding.bottom);
  };

  it('keeps a zoom at which every corner is already inside the padding', () => {
    expect(inside(11, 0, 0)).toBe(true);
    expect(zoomToHold(corners, centre, 11, 0, 0, 1000, 800, pad)).toBe(11);
  });

  it('on a tilted, turned map zooms out a quarter level at a time until the corners are inside, and no further', () => {
    expect(inside(12.6, -15, 60)).toBe(false);
    const z = zoomToHold(corners, centre, 12.6, -15, 60, 1000, 800, pad);
    expect(z).toBeLessThan(12.6);
    expect(((12.6 - z) / 0.25) % 1).toBeCloseTo(0, 9);
    expect(inside(z, -15, 60)).toBe(true);
    expect(inside(z + 0.25, -15, 60)).toBe(false);
  });

  it('counts the padding of each side', () => {
    const wide = { top: 40, right: 40, bottom: 40, left: 500 }; // an open panel on the left
    expect(zoomToHold(corners, centre, 11, 0, 0, 1000, 800, wide)).toBeLessThan(11);
  });

  it('gives up after 16 steps or at zoom 1', () => {
    const none = { top: 500, right: 600, bottom: 500, left: 600 }; // no room at all
    expect(zoomToHold(corners, centre, 11, 0, 0, 1000, 800, none)).toBe(7);
    expect(zoomToHold(corners, centre, 2, 0, 0, 1000, 800, none)).toBe(1);
  });
});
