import type { Vehicle } from './live';

/**
 * How far (screen pixels) a vehicle may be from where it was last drawn before everything is drawn again, while the
 * camera stands still. Seen from far a vehicle moves a hundredth of a pixel per frame: drawing it again each frame
 * rewrites every attribute and repaints the whole overlay for a change nobody can see.
 */
export const STILL_PX = 0.3;
/** The longest a still picture is kept (ms), whatever moved or did not. */
export const STILL_MAX_MS = 500;

const FOV = 0.6435011087932844; // MapLibre's vertical field of view, radians (see ScreenProjector)
const RAD = Math.PI / 180;

/**
 * How much larger than at the centre of the view the ground is drawn at the bottom edge of a screen pitched by
 * `pitch` degrees: the largest scale on screen, so a distance in pixels at the centre times this is the most it can
 * be anywhere. 1 from straight above.
 */
export function nearScale(pitch: number): number {
  const d = 0.5 / Math.tan(FOV / 2); // camera distance to the centre, in screen heights
  const sin = Math.sin(pitch * RAD);
  const cos = Math.cos(pitch * RAD);
  const u = (0.5 * d) / (cos * d + 0.5 * sin); // ground distance from the centre to the bottom edge, towards the camera
  return d / (d - u * sin);
}

/** What was drawn last: which vehicles, where, how faded. Arrays are reused and grow by doubling. */
export class Drawn {
  private n = -1; // nothing recorded yet
  private who: Vehicle[] = [];
  private at = new Float64Array(0); // lon, lat, alpha per vehicle

  record(vs: readonly Vehicle[]): void {
    const n = vs.length;
    if (this.at.length < n * 3) {
      let cap = Math.max(256, this.at.length / 3);
      while (cap < n) cap *= 2;
      this.at = new Float64Array(cap * 3);
    }
    this.who.length = n;
    for (let i = 0; i < n; i++) {
      const v = vs[i];
      this.who[i] = v;
      this.at[i * 3] = v.lon;
      this.at[i * 3 + 1] = v.lat;
      this.at[i * 3 + 2] = v.alpha;
    }
    this.n = n;
  }

  /**
   * Whether `vs` is no longer what was recorded: other vehicles (count, order, or a vehicle object replaced, as Live
   * does for a re-added trip), another alpha, or one of them more than `limitPx` pixels from where it was. `pxLon` and
   * `pxLat` are the pixels of a degree east and north. No allocation; stops at the first difference.
   */
  differs(vs: readonly Vehicle[], pxLon: number, pxLat: number, limitPx: number): boolean {
    const n = vs.length;
    if (n !== this.n) return true;
    const at = this.at;
    const who = this.who;
    const limit2 = limitPx * limitPx;
    for (let i = 0; i < n; i++) {
      const v = vs[i];
      if (v !== who[i] || v.alpha !== at[i * 3 + 2]) return true;
      const dx = (v.lon - at[i * 3]) * pxLon;
      const dy = (v.lat - at[i * 3 + 1]) * pxLat;
      if (dx * dx + dy * dy > limit2) return true;
    }
    return false;
  }
}
