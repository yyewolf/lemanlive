import { carDistances, carLengthOn, type Dims } from './chain';
import { M_PER_DEG_LAT, offset } from './geo';
import { type Kind, widthBoost, widthOf } from './meshes';

const RAD = Math.PI / 180;
import type { PathGeom, Pose } from './path';

/** The most the rim of the selection band shows on each side of the body, and past its nose and tail, in screen pixels. */
export const RIM_PX = 3;
/** The rim is at most this share of the drawn body width (so a small vehicle is not mostly band), and at least `MIN_RIM_PX`. */
export const RIM_SHARE = 0.3;
export const MIN_RIM_PX = 1.5;

/** The rim in pixels: 0.3 of the drawn body width, between 1.5 and 3. `mpp` is the map centre's metres per pixel. */
export function rimPx(kind: Kind, zoom: number, mpp: number): number {
  const body = (widthOf(kind) * widthBoost(kind, zoom)) / mpp;
  return Math.max(MIN_RIM_PX, Math.min(RIM_PX, RIM_SHARE * body));
}

/** Pitch beyond which the hidden far rim stops growing. */
const MAX_PITCH = 60;

/**
 * Metres of ground behind a body's far wall that the body hides from a camera tilted by `pitch` degrees: its height
 * times tan(pitch). The band's far side is widened by this much so its rim still shows beyond the roof. Zero when flat.
 */
export function hiddenFarRim(heightM: number, pitch: number): number {
  return heightM * Math.tan(Math.min(Math.max(pitch, 0), MAX_PITCH) * RAD);
}

/**
 * Width of the selection band in metres: the drawn body width plus a rim (`rimPx`) on each side at `mpp` metres per
 * pixel, plus `far` (see `Outline.far`) for the side the camera sees the body over.
 */
export function outlineWidthMetres(kind: Kind, zoom: number, mpp: number, far = 0): number {
  return widthOf(kind) * widthBoost(kind, zoom) + 2 * rimPx(kind, zoom, mpp) * mpp + far;
}

/** The same in screen pixels at the centre of the view, on a flat map unless `far` metres are added. */
export function outlineWidthPx(kind: Kind, zoom: number, mpp: number, far = 0): number {
  return outlineWidthMetres(kind, zoom, mpp, far) / mpp;
}

/**
 * Offset in pixels from a vehicle's centre to the centre of its label, so that the label's box (`boxW` x `boxH`) clears a
 * band of half-width `half` whose direction on screen is (dx, dy): above a band that runs sideways, beside one that runs
 * up and down, along the band's upward normal in between. Never nearer than `least` px. Written into `out`.
 */
export function labelOffset(dx: number, dy: number, half: number, boxW: number, boxH: number, gap: number, least: number, out: [number, number]): [number, number] {
  const len = Math.hypot(dx, dy);
  let nx = 0;
  let ny = -1;
  if (len > 1e-9) {
    nx = -dy / len;
    ny = dx / len;
    if (ny > 0 || (ny === 0 && nx < 0)) {
      nx = -nx;
      ny = -ny;
    }
  }
  const d = Math.max(least, half + gap + (boxW / 2) * Math.abs(nx) + (boxH / 2) * Math.abs(ny));
  out[0] = nx * d + 0; // + 0: never -0
  out[1] = ny * d + 0;
  return out;
}

type Body = { drawDist: number; geom: PathGeom; dims: Dims };

/**
 * The body centreline of a vehicle as lon/lat pairs: the front end (half a car ahead of the first car centre), every car
 * centre, the rear end (half a car behind the last): `count` = cars + 2 points, then the two ends pushed on by `rim`
 * pixels along the heading there, so a flat-ended band shows the rim at nose and tail too. The array is reused and grows
 * by doubling; only its first `2 * count` numbers are meaningful.
 *
 * On a tilted map the body hides the band's far rim, so the band is widened on that side by `hidden` metres (`hiddenFarRim`):
 * all points move half of it toward the far side and `far` reports the widening (to be added to the width). The far side
 * is the one the camera (looking along `mapBearing`) sees the train over, judged from the train's overall heading; a
 * train running along the view direction hides nothing sideways, so `far` shrinks to 0 then. The body also hides the
 * rim past the end the camera looks toward: that end moves further out along the train by `hidden` times the share of
 * the train's axis that lies along the view direction (all of it for a train heading the way the camera looks, nothing
 * for one crossing the view); the near end keeps just its rim.
 */
export class Outline {
  count = 0;
  far = 0; // metres added to the band's width, on the far side
  points = new Float64Array(0);
  private dist = new Float64Array(16);
  private pose: Pose = { lon: 0, lat: 0, bearing: 0 };

  fill(v: Body, mpp: number, hidden = 0, mapBearing = 0, rim = RIM_PX): number {
    const n = v.dims.cars;
    if (this.dist.length < n) this.dist = new Float64Array(n);
    const k = carDistances(v.drawDist, v.geom.length, v.dims, this.dist);
    const half = carLengthOn(v.geom.length, v.dims) / 2;
    const count = k + 2;
    if (this.points.length < count * 2) {
      let cap = Math.max(32, this.points.length);
      while (cap < count * 2) cap *= 2;
      this.points = new Float64Array(cap);
    }
    const p = this.pose;
    const out = this.points;
    for (let i = 0; i < count; i++) {
      const at = i === 0 ? this.dist[0] + half : i === count - 1 ? this.dist[k - 1] - half : this.dist[i - 1];
      v.geom.poseAt(at, p);
      out[i * 2] = p.lon;
      out[i * 2 + 1] = p.lat;
      if (i === 0) offset(p.lon, p.lat, p.bearing, rim * mpp, 0, out, 0);
      else if (i === count - 1) offset(p.lon, p.lat, p.bearing + 180, rim * mpp, 0, out, i);
    }
    this.count = count;
    this.far = 0;
    if (hidden > 0 && count >= 2) {
      const lat0 = out[1];
      const kx = M_PER_DEG_LAT * Math.cos(lat0 * RAD);
      const te = (out[0] - out[(count - 1) * 2]) * kx; // rear to front, metres east and north
      const tn = (out[1] - out[(count - 1) * 2 + 1]) * M_PER_DEG_LAT;
      const len = Math.hypot(te, tn);
      if (len > 1e-9) {
        // the far end: the one the camera looks toward along the train, pushed out by what the body hides there
        const along = (te / len) * Math.sin(mapBearing * RAD) + (tn / len) * Math.cos(mapBearing * RAD); // cos of the angle
        const push = hidden * Math.abs(along);
        const end = along >= 0 ? 0 : count - 1;
        const sign = along >= 0 ? 1 : -1;
        out[end * 2] += (sign * (te / len) * push) / kx;
        out[end * 2 + 1] += (sign * (tn / len) * push) / M_PER_DEG_LAT;
        // the unit normal pointing the way the camera looks; w = how much of it that is
        let ne = -tn / len;
        let nn = te / len;
        const w = ne * Math.sin(mapBearing * RAD) + nn * Math.cos(mapBearing * RAD);
        if (w < 0) {
          ne = -ne;
          nn = -nn;
        }
        this.far = hidden * Math.abs(w);
        const de = (ne * this.far) / 2 / kx;
        const dn = (nn * this.far) / 2 / M_PER_DEG_LAT;
        for (let i = 0; i < count; i++) {
          out[i * 2] += de;
          out[i * 2 + 1] += dn;
        }
      }
    }
    return count;
  }
}
