import { describe, expect, it } from 'vitest';
import { brightness, FILL_DIRECTION, faceMultiplier, lightFor, MATERIAL, sunPosition, WALL_FLOOR, WALL_MAX } from './sun';

describe('sun', () => {
  it('sun over Geneva', () => {
    const s = sunPosition(Date.UTC(2026, 5, 21, 11, 37), 46.2, 6.14);
    expect(s.altitude).toBeCloseTo(67.2, 0);
    expect(Math.abs(s.azimuth - 180)).toBeLessThan(1.5);
    expect(sunPosition(Date.UTC(2026, 11, 20, 23, 36), 46.2, 6.14).altitude).toBeCloseTo(-67.2, 0);
  });

  it('lightFor points light away from the sun', () => {
    const l = lightFor({ azimuth: 180, altitude: 45 });
    expect(l.direction.map((v) => +v.toFixed(4))).toEqual([0, 0.7071, -0.7071]);
    expect(l.night).toBe(false);
    expect(lightFor({ azimuth: 0, altitude: -7 }).night).toBe(true);
    expect(lightFor({ azimuth: 0, altitude: -5 }).night).toBe(false);
  });

  it('is brighter by day than at dusk, and dimmest at night', () => {
    const day = lightFor({ azimuth: 180, altitude: 45 });
    const dusk = lightFor({ azimuth: 270, altitude: 4 });
    const night = lightFor({ azimuth: 0, altitude: -30 });
    expect(day.sunIntensity).toBeGreaterThan(dusk.sunIntensity);
    expect(dusk.sunIntensity).toBeGreaterThan(night.sunIntensity);
    expect(night.sunIntensity).toBe(0);
    expect(day.fillIntensity).toBeLessThan(dusk.fillIntensity); // the fill finishes the roof where the sun cannot
    expect(night.fillIntensity).toBeGreaterThan(dusk.fillIntensity);
    expect(night.ambient).toBeGreaterThan(0);
  });

  it('azimuth runs east in the morning and west in the afternoon', () => {
    const am = sunPosition(Date.UTC(2026, 11, 2, 7, 30), 46.2, 6.14); // 08:30 CET
    expect(Math.abs(am.azimuth - 127)).toBeLessThan(1);
    expect(Math.abs(am.altitude - 3.6)).toBeLessThan(1);
    const pm = sunPosition(Date.UTC(2026, 11, 2, 14, 30), 46.2, 6.14); // 15:30 CET
    expect(Math.abs(pm.azimuth - 223)).toBeLessThan(1);
    expect(Math.abs(pm.altitude - 10)).toBeLessThan(1);
  });

  it('light from a sun in the east travels west', () => {
    const l = lightFor({ azimuth: 90, altitude: 30 });
    expect(l.direction[0]).toBeLessThan(0);
    expect(l.direction[0]).toBeCloseTo(-Math.cos(Math.PI / 6), 4);
    expect(l.direction[1]).toBeCloseTo(0, 6);
  });
});

describe('face brightness', () => {
  const up: [number, number, number] = [0, 0, 1];
  const south: [number, number, number] = [0, -1, 0]; // the wall facing a sun due south
  const north: [number, number, number] = [0, 1, 0]; // its shade side
  const east: [number, number, number] = [1, 0, 0]; // the wall the fill light (travelling west) lights
  const west: [number, number, number] = [-1, 0, 0];
  const mult = (alt: number, n: [number, number, number]) => faceMultiplier(alt, n, lightFor({ azimuth: 180, altitude: alt }).direction);

  it('a roof is exactly 1.00 of the body colour at every sun altitude, day, twilight and night', () => {
    for (let alt = -90; alt <= 90; alt += 0.5) expect(Math.abs(mult(alt, up) - 1), `altitude ${alt}`).toBeLessThan(1e-9);
    expect(MATERIAL.specularColor).toEqual([0, 0, 0]); // nothing is added on top: the colour is the palette's
  });

  it('exact multipliers of the roof, the wall facing the sun, the wall facing the fill and the shade wall', () => {
    // [altitude, roof, wall toward the sun (south), wall toward the fill (east), shade (north)]; below 0 degrees there is no sun
    const table: [number, number, number, number, number][] = [
      [-20, 1, 0.66, 0.7866, 0.66],
      [-6, 1, 0.66, 0.7866, 0.66],
      [0, 1, 0.66, 0.7866, 0.66],
      [6, 1, 0.7086, 0.7847, 0.66],
      [12, 1, 0.7614, 0.7786, 0.66],
      [45, 1, 0.8088, 0.7312, 0.66],
    ];
    for (const [alt, roof, toSun, toFill, shade] of table) {
      expect(mult(alt, up), `roof at ${alt}`).toBeCloseTo(roof, 4);
      expect(mult(alt, south), `sun wall at ${alt}`).toBeCloseTo(toSun, 4);
      expect(mult(alt, east), `fill wall at ${alt}`).toBeCloseTo(toFill, 4);
      expect(mult(alt, north), `shade wall at ${alt}`).toBeCloseTo(shade, 4);
    }
    expect(brightness(0)).toEqual({ ambient: 1.2, sun: 0, fill: expect.closeTo(0.6047, 4) }); // night: the fill alone lifts the roof
    expect(brightness(45).sun).toBeCloseTo(0.3508, 4);
    expect(brightness(45).fill).toBeCloseTo(0.34, 4);
    for (const alt of [6, 12, 45]) expect(mult(alt, south) - mult(alt, north), `alt ${alt}`).toBeGreaterThan(0.04); // the sun's own wall against the shade
    expect(brightness(67).fill).toBe(0); // high sun carries the roof
  });

  it('every wall stays between 0.60 and 0.90 of the body colour, below the roof, and the walls differ from one another', () => {
    expect(WALL_FLOOR).toBeGreaterThanOrEqual(0.6);
    expect(WALL_MAX).toBeLessThanOrEqual(0.9);
    for (let alt = -90; alt <= 70; alt += 0.5) {
      for (const az of [0, 45, 90, 135, 180, 225, 270, 315]) {
        const d = lightFor({ azimuth: az, altitude: alt }).direction;
        for (let a = 0; a < 360; a += 15) {
          const n: [number, number, number] = [Math.sin((a * Math.PI) / 180), Math.cos((a * Math.PI) / 180), 0];
          const m = faceMultiplier(alt, n, d);
          expect(m, `wall ${a} under sun ${az}/${alt}`).toBeGreaterThanOrEqual(0.6);
          expect(m, `wall ${a} under sun ${az}/${alt}`).toBeLessThanOrEqual(0.9);
        }
      }
      // the walls are not one flat tone: the brightest and the darkest differ by over 0.1 at any altitude up to 70 degrees
      const walls = Array.from({ length: 24 }, (_, k) => {
        const n: [number, number, number] = [Math.sin((k * 15 * Math.PI) / 180), Math.cos((k * 15 * Math.PI) / 180), 0];
        return mult(alt, n);
      });
      expect(Math.max(...walls) - Math.min(...walls), `alt ${alt}`).toBeGreaterThan(0.1);
    }
  });

  it('is continuous: roof, walls and the lights themselves move by under 0.01 per 0.1 degree of sun altitude', () => {
    let prev = [mult(-30, up), mult(-30, south), mult(-30, east), brightness(-30).sun, brightness(-30).fill];
    for (let alt = -29.9; alt <= 90; alt += 0.1) {
      const b = brightness(alt);
      const now = [mult(alt, up), mult(alt, south), mult(alt, east), b.sun, b.fill];
      now.forEach((x, i) => expect(Math.abs(x - prev[i]), `quantity ${i} at ${alt}`).toBeLessThan(0.01));
      prev = now;
      expect(Math.min(b.ambient, b.sun, b.fill)).toBeGreaterThanOrEqual(0);
    }
    expect(FILL_DIRECTION[0]).toBeLessThan(0);
  });
});
