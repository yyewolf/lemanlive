import { describe, expect, it } from 'vitest';
import { lightFor, sunPosition } from './sun';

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
    expect(day.ambient).toBeGreaterThan(night.ambient);
    expect(night.ambient).toBeGreaterThan(0);
  });
});
