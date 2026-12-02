import { describe, expect, it } from 'vitest';
import { brightness, FILL_DIRECTION, faceMultiplier, lightFor, sunPosition } from './sun';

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
    expect(day.fillIntensity).toBe(0);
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
  const towardFill: [number, number, number] = [1, 0, 0]; // fill travels west, so an east-facing wall is lit
  const awayFromFill: [number, number, number] = [-1, 0, 0];
  const sun45 = lightFor({ azimuth: 180, altitude: 45 }).direction;
  const below = lightFor({ azimuth: 0, altitude: -20 }).direction;

  it('keeps every face between 0.60 and 0.85 of the base colour at night, and the faces differ', () => {
    const m = [up, towardFill, awayFromFill].map((n) => faceMultiplier(-20, n, below));
    for (const x of m) {
      expect(x).toBeGreaterThanOrEqual(0.6);
      expect(x).toBeLessThanOrEqual(0.85);
    }
    expect(new Set(m.map((x) => x.toFixed(3))).size).toBe(3);
    expect(FILL_DIRECTION[0]).toBeLessThan(0);
  });

  it('leaves the daytime look as it was', () => {
    expect(brightness(45)).toEqual({ ambient: 1, sun: 1.25, fill: 0 });
    expect(faceMultiplier(45, up, sun45)).toBeCloseTo(0.55 + 0.6 * 1.25 * Math.SQRT1_2, 6);
    expect(faceMultiplier(45, [0, -1, 0], sun45)).toBeCloseTo(0.55 + 0.6 * 1.25 * Math.SQRT1_2, 6); // wall facing the sun
    expect(faceMultiplier(45, [0, 1, 0], sun45)).toBeCloseTo(0.55, 6); // shaded wall
  });

  it('is continuous and never negative', () => {
    for (const edge of [-6, 0, 12]) {
      const a = brightness(edge - 1e-4);
      const b = brightness(edge + 1e-4);
      expect(Math.abs(a.ambient - b.ambient)).toBeLessThan(0.01);
      expect(Math.abs(a.sun - b.sun)).toBeLessThan(0.01);
      expect(Math.abs(a.fill - b.fill)).toBeLessThan(0.01);
    }
    for (let alt = -90; alt <= 90; alt += 0.5) {
      const b = brightness(alt);
      expect(Math.min(b.ambient, b.sun, b.fill)).toBeGreaterThanOrEqual(0);
      for (const n of [up, towardFill, awayFromFill]) expect(faceMultiplier(alt, n, below)).toBeGreaterThanOrEqual(0);
    }
    // body brightness steps by under 0.01 per 0.1 degree of sun altitude
    let prev = faceMultiplier(-30, up, lightFor({ azimuth: 180, altitude: -30 }).direction);
    for (let alt = -29.9; alt <= 40; alt += 0.1) {
      const now = faceMultiplier(alt, up, lightFor({ azimuth: 180, altitude: alt }).direction);
      expect(Math.abs(now - prev)).toBeLessThan(0.01);
      prev = now;
    }
  });
});
