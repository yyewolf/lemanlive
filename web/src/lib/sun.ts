const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;
const NIGHT_BELOW = -6; // degrees: civil dusk is over

/** NOAA solar position: altitude above the horizon and azimuth clockwise from north, both in degrees (no refraction). */
export function sunPosition(utcMs: number, lat: number, lon: number): { azimuth: number; altitude: number } {
  const jd = utcMs / 86400000 + 2440587.5;
  const t = (jd - 2451545.0) / 36525; // Julian centuries since J2000
  const l0 = (280.46646 + t * (36000.76983 + t * 0.0003032)) % 360; // mean longitude
  const m = (357.52911 + t * (35999.05029 - 0.0001537 * t)) * RAD; // mean anomaly
  const e = 0.016708634 - t * (0.000042037 + 0.0000001267 * t); // orbit eccentricity
  const c =
    (Math.sin(m) * (1.914602 - t * (0.004817 + 0.000014 * t)) +
      Math.sin(2 * m) * (0.019993 - 0.000101 * t) +
      Math.sin(3 * m) * 0.000289) *
    RAD; // equation of centre
  const trueLon = l0 * RAD + c;
  const omega = (125.04 - 1934.136 * t) * RAD;
  const lambda = trueLon - (0.00569 + 0.00478 * Math.sin(omega)) * RAD; // apparent longitude
  const eps =
    (23 + (26 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001813))) / 60) / 60 + 0.00256 * Math.cos(omega)) * RAD;
  const decl = Math.asin(Math.sin(eps) * Math.sin(lambda));
  const y = Math.tan(eps / 2) ** 2;
  const eqTime =
    4 *
    DEG *
    (y * Math.sin(2 * l0 * RAD) - 2 * e * Math.sin(m) + 4 * e * y * Math.sin(m) * Math.cos(2 * l0 * RAD) -
      0.5 * y * y * Math.sin(4 * l0 * RAD) - 1.25 * e * e * Math.sin(2 * m)); // minutes
  const minutes = (((utcMs % 86400000) + 86400000) % 86400000) / 60000;
  const hourAngle = ((minutes + eqTime + 4 * lon) / 4 - 180) * RAD; // 0 at solar noon, positive in the afternoon
  const phi = lat * RAD;
  const sinAlt = Math.sin(phi) * Math.sin(decl) + Math.cos(phi) * Math.cos(decl) * Math.cos(hourAngle);
  const altitude = Math.asin(Math.min(1, Math.max(-1, sinAlt)));
  const azimuth = Math.atan2(Math.sin(hourAngle), Math.cos(hourAngle) * Math.sin(phi) - Math.tan(decl) * Math.cos(phi));
  return { azimuth: (azimuth * DEG + 180 + 360) % 360, altitude: altitude * DEG };
}

export type Light = { direction: [number, number, number]; sunIntensity: number; ambient: number; night: boolean };

/** Rounded to 1e-9 and never -0, so a due-south sun gives exactly 0 east. */
const clean = (v: number) => Math.round(v * 1e9) / 1e9 + 0;

const smooth = (x: number) => {
  const k = Math.min(1, Math.max(0, x));
  return k * k * (3 - 2 * k);
};

/** Deck lighting for a sun position. `direction` is the way the light travels (east, north, up): minus the unit vector
 *  toward the sun. Daylight fades in between -6 and 12 degrees; ambient never reaches zero so night shapes stay readable. */
export function lightFor(sun: { azimuth: number; altitude: number }): Light {
  const az = sun.azimuth * RAD;
  const alt = sun.altitude * RAD;
  const k = smooth((sun.altitude - NIGHT_BELOW) / 18);
  return {
    direction: [-Math.sin(az) * Math.cos(alt), -Math.cos(az) * Math.cos(alt), -Math.sin(alt)].map(clean) as [number, number, number],
    sunIntensity: sun.altitude <= 0 ? 0 : 1.25 * smooth(sun.altitude / 12),
    ambient: 0.55 + 0.45 * k,
    night: sun.altitude < NIGHT_BELOW,
  };
}
