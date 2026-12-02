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

export type Light = {
  direction: [number, number, number];
  sunIntensity: number;
  ambient: number;
  fillIntensity: number;
  night: boolean;
};

/** Phong material of the vehicle meshes; the layer and the brightness tests both read it. */
export const MATERIAL = { ambient: 0.55, diffuse: 0.6, shininess: 24, specularColor: [40, 40, 40] as [number, number, number] };

/** Direction the fixed fill light travels (east, north, up): from above and slightly from the east. */
export const FILL_DIRECTION: [number, number, number] = (() => {
  const v = [-0.35, 0, -0.94];
  const n = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / n, v[1] / n, v[2] / n];
})();

const smooth = (x: number) => {
  const k = Math.min(1, Math.max(0, x));
  return k * k * (3 - 2 * k);
};

/** Rounded to 1e-9 and never -0, so a due-south sun gives exactly 0 east. */
const clean = (v: number) => Math.round(v * 1e9) / 1e9 + 0;

/** Light intensities by sun altitude (degrees). The sun fades in over 0..12, and a fixed fill light plus a higher ambient
 *  take over as the sun goes down (full at -6 and below), so body colours stay readable at night. All continuous. */
export function brightness(altitude: number): { ambient: number; sun: number; fill: number } {
  const k = smooth((altitude - NIGHT_BELOW) / (12 - NIGHT_BELOW)); // 0 at night, 1 in full day
  return {
    ambient: 1.12 - 0.12 * k,
    sun: altitude <= 0 ? 0 : 1.25 * smooth(altitude / 12),
    fill: 0.35 * (1 - k),
  };
}

/** Deck lighting for a sun position. `direction` is the way the light travels (east, north, up): minus the unit vector
 *  toward the sun. */
export function lightFor(sun: { azimuth: number; altitude: number }): Light {
  const az = sun.azimuth * RAD;
  const alt = sun.altitude * RAD;
  const b = brightness(sun.altitude);
  return {
    direction: [-Math.sin(az) * Math.cos(alt), -Math.cos(az) * Math.cos(alt), -Math.sin(alt)].map(clean) as [number, number, number],
    sunIntensity: b.sun,
    ambient: b.ambient,
    fillIntensity: b.fill,
    night: sun.altitude < NIGHT_BELOW,
  };
}

/** What the material makes of a face with unit `normal` under the sun at `sunDirection` (travel direction): ambient term
 *  plus diffuse times the clamped cosine per light, as a multiple of the base colour. Specular is left out. */
export function faceMultiplier(altitude: number, normal: [number, number, number], sunDirection: [number, number, number]): number {
  const b = brightness(altitude);
  const lit = (d: [number, number, number]) => Math.max(0, -(normal[0] * d[0] + normal[1] * d[1] + normal[2] * d[2]));
  return MATERIAL.ambient * b.ambient + MATERIAL.diffuse * (b.sun * lit(sunDirection) + b.fill * lit(FILL_DIRECTION));
}
