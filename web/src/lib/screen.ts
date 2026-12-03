/** MapLibre's vertical field of view (radians); its camera sits `0.5 * height / tan(fov / 2)` px from the centre. */
const FOV = 0.6435011087932844;
const RAD = Math.PI / 180;

/**
 * Projects lon/lat to screen pixels from the camera's centre, zoom, bearing and pitch, like `map.project` but without
 * allocating (the label pass projects every vehicle every frame). Ground points only (no terrain, no padding).
 * `setView` once per frame, then `project` per point: it returns false for a point behind the camera and leaves the
 * result in `x` and `y`.
 */
export class ScreenProjector {
  x = 0;
  y = 0;
  private world = 512;
  private mx0 = 0;
  private my0 = 0;
  private cosB = 1;
  private sinB = 0;
  private sinP = 0;
  private d = 1; // camera distance to the centre, px
  private halfW = 0;
  private halfH = 0;

  setView(lon: number, lat: number, zoom: number, bearing: number, pitch: number, width: number, height: number): void {
    this.world = 512 * 2 ** zoom;
    this.mx0 = this.mercX(lon);
    this.my0 = this.mercY(lat);
    this.cosB = Math.cos(bearing * RAD);
    this.sinB = Math.sin(bearing * RAD);
    this.sinP = Math.sin(pitch * RAD);
    this.d = (0.5 * height) / Math.tan(FOV / 2);
    this.halfW = width / 2;
    this.halfH = height / 2;
  }

  private mercX(lon: number): number {
    return ((lon + 180) / 360) * this.world;
  }

  private mercY(lat: number): number {
    return (0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * RAD) / 2)) / (2 * Math.PI)) * this.world;
  }

  project(lon: number, lat: number): boolean {
    const east = this.mercX(lon) - this.mx0;
    const north = this.my0 - this.mercY(lat); // mercator y grows southward
    const right = east * this.cosB - north * this.sinB;
    const up = east * this.sinB + north * this.cosB;
    const depth = this.d + up * this.sinP;
    if (depth <= 0) return false;
    const k = this.d / depth;
    this.x = this.halfW + right * k;
    // up on the ground is foreshortened by the pitch: cos(pitch) of it, then the same perspective
    this.y = this.halfH - up * Math.sqrt(1 - this.sinP * this.sinP) * k;
    return true;
  }
}

export type Padding = { top: number; right: number; bottom: number; left: number };

const fitter = new ScreenProjector();

/**
 * The zoom at which a camera centred on `centre` shows every one of `corners` clear of `padding` on a screen of
 * `width` by `height`: `zoom` if it does already, else a quarter level lower at a time, at most 16 times and not below
 * zoom 1. Worked out on paper, so the map itself does not move (and tells nobody that it did) while this is found.
 */
export function zoomToHold(
  corners: readonly (readonly [number, number])[],
  centre: { lng: number; lat: number },
  zoom: number,
  bearing: number,
  pitch: number,
  width: number,
  height: number,
  padding: Padding,
): number {
  const inside = () => {
    fitter.setView(centre.lng, centre.lat, zoom, bearing, pitch, width, height);
    for (const [lon, lat] of corners) {
      if (!fitter.project(lon, lat)) return false;
      if (fitter.x < padding.left || fitter.x > width - padding.right || fitter.y < padding.top || fitter.y > height - padding.bottom) return false;
    }
    return true;
  };
  for (let i = 0; i < 16 && zoom > 1 && !inside(); i++) zoom -= 0.25;
  return zoom;
}
