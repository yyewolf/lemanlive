import { MapboxOverlay } from '@deck.gl/mapbox';
import { AmbientLight, DirectionalLight, LayerExtension, LightingEffect } from '@deck.gl/core';
import { IconLayer, PathLayer, ScatterplotLayer, TextLayer } from '@deck.gl/layers';
import { SimpleMeshLayer } from '@deck.gl/mesh-layers';
import type { Map as MapLibreMap } from 'maplibre-gl';
import type { Mode, Vehicle } from './live';
import { MODE_RANK, type Candidate } from './pick';
import { chordBearing, type PathGeom, type Pose } from './path';
import { carDistances, carLengthOn, carScale, trainLength } from './chain';
import { carMesh, heightBoost, kindFor, KINDS, NOMINAL, VARIANTS, widthBoost, widthOf, yawFor, type ColoredMesh, type Kind, type Variant } from './meshes';
import { radiusFor } from './palette';
import { dotScale, levelFor, type Level } from './zoom';
import { Declutter } from './declutter';
import { Drawn, nearScale, STILL_MAX_MS, STILL_PX } from './pace';
import { ScreenProjector } from './screen';
import { offset } from './geo';
import { tokenColor } from './token';
import { BodyLine, labelOffset } from './outline';
import { groundBase, groundEpoch, groundFrame, groundOn, groundZ } from './ground';
import { railFor, underOpacity, type Rail } from './rail';
import { PathBuffers, sleeperMesh, Track, TRACK_REACH_M } from './track';
import { CONCRETE, TRACK_MATERIALS, type TrackMaterialKind } from './track-material';
import { spanAt, trackZ, tunnelOpacity } from './structures';
import { faceMultiplier, FILL_DIRECTION, LIGHT_COLOR, lightFor, MATERIAL, sunPosition } from './sun';

const GLOW_ALPHA = 0.18 * 255;
const CORE_ALPHA = 0.95 * 255;
const BUS_LABEL_ZOOM = 13;
const LABEL_OFFSET = 14; // px above the shape's centre
export const LABEL_FONT = "'Archivo Variable', 'Helvetica Neue', Arial, sans-serif";
const LABEL_PAD_X = 3; // px, the chip's horizontal padding (backgroundPadding)
const LABEL_BOX_H = 18; // px: the chip, 12 px text with 1 px padding, plus a margin
const LABEL_RISE = LABEL_OFFSET + 4; // px from the vehicle to the middle of its label
const SELECTED_LABEL_RISE = 28; // px: the selected vehicle's label clears its ring (dots and shapes)
const SELECTED_LABEL_GAP = 4; // px between the selected vehicle's body and its label's box (models level)

/** The width of a label chip in px for a text: measured once per text on a canvas, else about 7.2 px per character. */
const widthCache = new Map<string, number>();
let measure: CanvasRenderingContext2D | null | undefined;
/** Rises when the cache is cleared, so Vehicles measures its labels again. */
let widthEpoch = 0;
/** Forgets the measured widths: those taken with the fallback font are wrong once the real font has loaded. */
export function forgetLabelWidths(): void {
  widthCache.clear();
  widthEpoch++;
}
/** Back to a fresh canvas and fonts listener (tests). */
export function resetLabelMeasure(): void {
  measure = undefined;
  forgetLabelWidths();
}
function labelWidth(text: string): number {
  let w = widthCache.get(text);
  if (w === undefined) {
    if (measure === undefined) {
      measure = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
      if (measure) measure.font = `600 12px ${LABEL_FONT}`;
      const fonts = typeof document === 'undefined' ? undefined : document.fonts;
      fonts?.addEventListener?.('loadingdone', forgetLabelWidths);
      fonts?.ready?.then(forgetLabelWidths);
    }
    w = (measure ? measure.measureText(text).width : text.length * 7.2) + 2 * LABEL_PAD_X;
    widthCache.set(text, w);
  }
  return w;
}

/** Priority of a label: selected first, then rail, tram and metro, bus, the rest. */
const LABEL_RANK: Record<Mode, number> = { rail: 0, tram: 1, metro: 1, bus: 2, boat: 3, funicular: 3, cablecar: 3 };

/** The GLSL injected by `ConstantPixelSize` (exported for the test that checks the installed deck still has its hooks). */
export const CONSTANT_PIXEL_INJECT = {
  'vs:DECKGL_FILTER_SIZE':
    'size.xy *= project_position_to_clipspace(geometry.worldPosition, vec3(0.0), vec3(0.0)).w / project.focalDistance;',
};

/**
 * Keeps the pixel size of text, circles and flat glyphs constant on a pitched map. deck scales every pixel offset by
 * focalDistance / w, where w is the clip-space depth of the anchor point: 1 at the centre of the view, so nearer points
 * came out larger and farther ones smaller. The offsets are scaled back by w / focalDistance. Both branches of the
 * vertex shaders (billboard: clip-space offset; flat: common-space offset) call DECKGL_FILTER_SIZE with the offset
 * and apply the perspective afterwards, but in opposite order relative to DECKGL_FILTER_GL_POSITION, so w is computed
 * inside the one hook used, from the anchor, and never taken from another hook.
 *
 * The hook is a function defined above the shader's attributes, so it reads the anchor from `geometry.worldPosition`,
 * which every one of these shaders sets first thing in main().
 *
 * Written against deck.gl 9.4.2 (GLSL, WebGL) for ScatterplotLayer, IconLayer, TextLayer. It breaks, silently, if a
 * later deck renames DECKGL_FILTER_SIZE, `geometry.worldPosition` or `project_position_to_clipspace`, uses WGSL (WebGPU) shaders, or stops passing the offset through that hook;
 * vehicles.test.ts reads the installed shader sources and fails when the names are gone.
 */
export class ConstantPixelSize extends LayerExtension {
  static override extensionName = 'ConstantPixelSize';
  override getShaders() {
    return { inject: CONSTANT_PIXEL_INJECT };
  }
}
const CONSTANT_PIXELS = [new ConstantPixelSize()];

/** Shape length in pixels by mode. */
const LENGTH: Record<Mode, number> = { rail: 28, tram: 22, boat: 24, bus: 16, metro: 16, funicular: 16, cablecar: 16 };
const lengthFor = (mode: Mode) => LENGTH[mode] ?? LENGTH.bus;

const RING_GAP_PX = 4; // the stroke's inner edge then clears the glyph by 3 px

/** The selection ring's radius in screen pixels: just outside the dot or the whole glyph. At the models level nothing
 *  is drawn round the selected vehicle: its label and the open panel say which it is. */
export function ringRadiusPx(level: Exclude<Level, 'models'>, mode: Mode): number {
  return (level === 'dots' ? radiusFor(mode) : lengthFor(mode) / 2) + RING_GAP_PX;
}

const ICON_W = 24;
const ICON_H = 64;
const NOSE = 20;

/** A square-ended bar with a pointed nose, white, pointing up (north). Tinted per vehicle through `mask`. With `pad`, the
 *  same shape grown by `pad` icon pixels all round on a canvas that much larger: the edge drawn under it over imagery. */
function drawAtlas(pad = 0): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = ICON_W + 2 * pad;
  c.height = ICON_H + 2 * pad;
  const ctx = c.getContext('2d');
  if (ctx) {
    ctx.translate(pad, pad);
    ctx.fillStyle = ctx.strokeStyle = '#fff';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 2 * pad;
    ctx.beginPath();
    ctx.moveTo(ICON_W / 2, 0);
    ctx.lineTo(ICON_W, NOSE);
    ctx.lineTo(ICON_W, ICON_H);
    ctx.lineTo(0, ICON_H);
    ctx.lineTo(0, NOSE);
    ctx.closePath();
    ctx.fill();
    if (pad) ctx.stroke();
  }
  return c;
}
const ICON_MAPPING = { bar: { x: 0, y: 0, width: ICON_W, height: ICON_H, mask: true } };
// The edge over imagery: 4 icon pixels all round, which is 1 px on a 16 px glyph and 1.75 px on the 28 px train.
const EDGE_PAD = 4;
const EDGE_SCALE = (ICON_H + 2 * EDGE_PAD) / ICON_H; // grows the padded icon so the shape inside keeps its size
const EDGE_MAPPING = { bar: { x: 0, y: 0, width: ICON_W + 2 * EDGE_PAD, height: ICON_H + 2 * EDGE_PAD, mask: true } };
/** The outline of dots and shapes over imagery, in screen pixels. */
const EDGE_DOT_PX = 1.5;

/** Heading of a 2D shape: the chord over the glyph's length (in metres at this zoom) centred on the vehicle, so
 *  short wiggles of a dense path do not turn it. A vehicle without a path keeps its own bearing. */
export function shapeBearing(v: Pick<Vehicle, 'mode' | 'bearing'> & Partial<Pick<Vehicle, 'geom' | 'drawDist'>>, metresPerPixel: number): number {
  if (!v.geom || v.drawDist === undefined) return v.bearing;
  return chordBearing(v.geom, v.drawDist, (lengthFor(v.mode) * metresPerPixel) / 2);
}

/** Per-vehicle attributes for deck's binary mode. Arrays are reused between frames and grow by doubling. */
export class VehicleBuffers {
  count = 0;
  ids: string[] = [];
  positions = new Float32Array(0);
  angles = new Float32Array(0);
  sizes = new Float32Array(0);
  colors = new Uint8Array(0);
  /** The outline colour of each shape (`edgeRgb` and the vehicle's alpha), for the layer under the shapes over imagery. */
  edgeColors = new Uint8Array(0);
  edgeRgb: [number, number, number] = [0, 0, 0];

  /** `metresPerPixel` turns the glyph's pixel length into the path stretch its heading is measured over. */
  fill(vs: Vehicle[], metresPerPixel: number): void {
    if (vs.length * 4 > this.colors.length || this.colors.length === 0) {
      let cap = Math.max(256, this.colors.length / 4);
      while (cap < vs.length) cap *= 2;
      this.positions = new Float32Array(cap * 3);
      this.angles = new Float32Array(cap);
      this.sizes = new Float32Array(cap);
      this.colors = new Uint8Array(cap * 4);
      this.edgeColors = new Uint8Array(cap * 4);
    }
    this.count = vs.length;
    this.ids.length = vs.length;
    for (let i = 0; i < vs.length; i++) {
      const v = vs[i];
      const c = v.rgb;
      this.ids[i] = v.id;
      this.positions[i * 3] = v.lon;
      this.positions[i * 3 + 1] = v.lat;
      this.positions[i * 3 + 2] = vehicleZ(v);
      this.angles[i] = -shapeBearing(v, metresPerPixel); // deck rotates counter-clockwise, bearings run clockwise
      this.sizes[i] = lengthFor(v.mode);
      this.colors[i * 4] = c[0];
      this.colors[i * 4 + 1] = c[1];
      this.colors[i * 4 + 2] = c[2];
      this.colors[i * 4 + 3] = Math.round(v.alpha * 255);
      this.edgeColors[i * 4] = this.edgeRgb[0];
      this.edgeColors[i * 4 + 1] = this.edgeRgb[1];
      this.edgeColors[i * 4 + 2] = this.edgeRgb[2];
      this.edgeColors[i * 4 + 3] = this.colors[i * 4 + 3];
    }
  }
}

/** A car's place in its train: boats and single units are `single`; otherwise the first car is the head. */
function variantOf(kind: Kind, index: number, cars: number): Variant {
  if (cars === 1 || kind === 'boat') return 'single';
  return index === 0 ? 'head' : index === cars - 1 ? 'tail' : 'middle';
}

/** Per-car attributes of one (kind, variant): each car sits on its own point of the path and lies along its chord.
 *  Arrays are reused and grow by doubling. */
export class CarBuffers {
  count = 0;
  owner = new Uint32Array(0); // index of the car's vehicle in the list passed to CarScene.fill
  positions = new Float64Array(0);
  orientations = new Float32Array(0); // pitch, yaw, roll in degrees
  lengths = new Float32Array(0); // metres, shrunk with the train only when the whole path is shorter than it
  colors = new Uint8Array(0);

  constructor(
    readonly kind: Kind,
    readonly variant: Variant,
  ) {}

  /** Room for `n` cars; contents are not kept (the scene fills every buffer from scratch each frame). */
  reserve(n: number): void {
    if (n <= this.owner.length) return;
    let cap = Math.max(64, this.owner.length);
    while (cap < n) cap *= 2;
    this.owner = new Uint32Array(cap);
    this.positions = new Float64Array(cap * 3);
    this.orientations = new Float32Array(cap * 3);
    this.lengths = new Float32Array(cap);
    this.colors = new Uint8Array(cap * 4);
  }
}

const KIND_INDEX = Object.fromEntries(KINDS.map((k, i) => [k, i])) as Record<Kind, number>;
const VARIANT_INDEX = Object.fromEntries(VARIANTS.map((v, i) => [v, i])) as Record<Variant, number>;
const slotOf = (kind: Kind, variant: Variant) => KIND_INDEX[kind] * VARIANTS.length + VARIANT_INDEX[variant];

/** Cars drawn for a vehicle: its train, or one car when the path is too short for even a half-size train. */
const carCount = (v: Vehicle) => (carScale(v.geom.length, v.dims) === 0 ? 1 : v.dims.cars);

const M_PER_DEG = 111_195.08; // metres per degree of latitude
/** Sleepers are drawn from this many metres per pixel down (0.6 m apart: 2.4 px and more), within this many pixels of the centre. */
const SLEEPER_MAX_MPP = 0.25;
const SLEEPER_RADIUS_PX = 900;
const SLEEPER_MESH = (() => {
  const m = sleeperMesh();
  return { attributes: { positions: { value: m.positions, size: 3 }, normals: { value: m.normals, size: 3 } }, indices: { value: m.indices, size: 1 } };
})();
/** The steepest a car is drawn tilted (degrees): beyond, the ground under it is not its track (a bridge, a tunnel). */
const MAX_GRADE_DEG = 30;

/**
 * The tilt of a car (degrees, nose up positive) whose front is `rise` metres above its rear, `run` metres apart over
 * the ground. Deck turns the model about its X axis (across the car) by the orientation's third value: the nose, +Y,
 * rises with it.
 */
export function gradeFor(rise: number, run: number): number {
  if (!(run > 0)) return 0;
  const deg = (Math.atan2(rise, run) * 180) / Math.PI;
  return Math.max(-MAX_GRADE_DEG, Math.min(MAX_GRADE_DEG, deg));
}

/** Every car of every vehicle, sorted into one buffer per (kind, variant) in a single walk over the vehicles. */
export class CarScene {
  /** Indexed by kind then variant (`get` finds one). */
  readonly buffers: CarBuffers[] = KINDS.flatMap((k) => VARIANTS.map((v) => new CarBuffers(k, v)));
  private need = new Uint32Array(KINDS.length * VARIANTS.length);
  private dist = new Float64Array(16);
  private front: Pose = { lon: 0, lat: 0, bearing: 0 };
  private rear: Pose = { lon: 0, lat: 0, bearing: 0 };

  get(kind: Kind, variant: Variant): CarBuffers {
    return this.buffers[slotOf(kind, variant)];
  }

  /** Writes the cars of all vehicles, front car first, each in its vehicle's own colour. */
  fill(vs: Vehicle[]): void {
    const need = this.need;
    need.fill(0);
    for (let vi = 0; vi < vs.length; vi++) {
      const v = vs[vi];
      const kind = kindFor(v.mode);
      const n = carCount(v);
      if (n === 1 || kind === 'boat') need[slotOf(kind, 'single')] += n;
      else {
        need[slotOf(kind, 'head')]++;
        need[slotOf(kind, 'tail')]++;
        need[slotOf(kind, 'middle')] += n - 2;
      }
    }
    for (let i = 0; i < this.buffers.length; i++) {
      this.buffers[i].reserve(need[i]);
      this.buffers[i].count = 0;
    }
    for (let vi = 0; vi < vs.length; vi++) {
      const v = vs[vi];
      const kind = kindFor(v.mode);
      const { dims } = v;
      if (this.dist.length < dims.cars) this.dist = new Float64Array(dims.cars);
      const cars = carDistances(v.drawDist, v.geom.length, dims, this.dist);
      const length = carLengthOn(v.geom.length, dims);
      const c = v.rgb;
      const st = v.structs;
      const rail = railOf(v);
      for (let i = 0; i < cars; i++) {
        const b = this.buffers[slotOf(kind, variantOf(kind, i, cars))];
        const n = b.count++;
        v.geom.poseAt(this.dist[i] + length / 2, this.front);
        v.geom.poseAt(this.dist[i] - length / 2, this.rear);
        const mx = (this.front.lon + this.rear.lon) / 2;
        const my = (this.front.lat + this.rear.lat) / 2;
        const dx = (this.front.lon - this.rear.lon) * Math.cos((my * Math.PI) / 180);
        const dy = this.front.lat - this.rear.lat;
        // the chord of the car's two ends; a car too short to have one keeps the path's heading
        const bearing = Math.hypot(dx, dy) > 1e-12 ? ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360 : this.front.bearing;
        // on relief a train runs on its rail (see Rail): the track smoothed flat, through hills and over hollows, so a
        // car lies along it between its ends and barely tilts; under the ground it is drawn faint, as in a tunnel. What
        // has no rail (a bus, a boat) sits on the ground under its ends; a cable car's cabin hangs level.
        const level = v.mode === 'cablecar';
        let zf: number, zr: number, zm: number;
        let under = 1;
        if (rail) {
          zf = rail.z(this.dist[i] + length / 2);
          zr = rail.z(this.dist[i] - length / 2);
          zm = (zf + zr) / 2;
          under = underOpacity(groundZ(mx, my) - zm);
        } else {
          zf = heightAt(v, this.dist[i] + length / 2, this.front.lon, this.front.lat);
          zr = heightAt(v, this.dist[i] - length / 2, this.rear.lon, this.rear.lat);
          zm = heightAt(v, this.dist[i], mx, my);
          if (!level) zm = Math.max((zf + zr) / 2, zm); // on a crest the line between the ends would cut into it
        }
        const run = Math.hypot(dx, dy) * M_PER_DEG || length;
        b.owner[n] = vi;
        b.positions[n * 3] = mx;
        b.positions[n * 3 + 1] = my;
        b.positions[n * 3 + 2] = zm;
        b.orientations[n * 3] = 0;
        b.orientations[n * 3 + 1] = yawFor(bearing);
        b.orientations[n * 3 + 2] = level ? 0 : gradeFor(zf - zr, run);
        b.lengths[n] = length;
        b.colors[n * 4] = c[0];
        b.colors[n * 4 + 1] = c[1];
        b.colors[n * 4 + 2] = c[2];
        b.colors[n * 4 + 3] = Math.round(v.alpha * 255 * Math.min(under, tunnelOpacity(st, this.dist[i]))); // faint under a hill
      }
    }
  }
}

/** The rail `v` runs on, ready to read on the ground of this frame; undefined for a vehicle without one, or on a flat map. */
export function railOf(v: Pick<Vehicle, 'geom' | 'structs' | 'mode'>): Rail | undefined {
  if (!groundOn()) return undefined;
  return railFor(v.geom, v.structs, v.mode)?.use(groundZ, groundEpoch());
}

/** Height of the vehicle's middle as drawn, `drawDist` along its path at (lon, lat): its rail there, else the ground. */
export function vehicleZ(v: Pick<Vehicle, 'geom' | 'structs' | 'mode' | 'drawDist' | 'lon' | 'lat'>): number {
  const rail = railOf(v);
  return rail ? rail.z(v.drawDist) : groundZ(v.lon, v.lat);
}

/** Height of `v`'s track `dist` along its path, at (lon, lat) on it: the ground, unless a tunnel or bridge holds it. */
function heightAt(v: Vehicle, dist: number, lon: number, lat: number): number {
  return spanAt(v.structs, dist) < 0 ? groundZ(lon, lat) : trackZ(v.geom, v.structs, dist, groundZ);
}

const LAMP_COLOR: [number, number, number] = [255, 236, 196];
const LAMP_SPACING = 0.8; // metres either side of the centre line
const LAMP_HEIGHT = 1; // metres above the rails
const LAMP_RADIUS = 0.35; // metres
const LAMP_MIN_PIXELS = 1.5;

/** The two headlamps of every leading car (night only): reused typed arrays, grown by doubling. */
export class Headlights {
  count = 0;
  positions = new Float64Array(0); // lon, lat, height per lamp
  colors = new Uint8Array(0);
  radii = new Float32Array(0); // metres
  private spot = new Float64Array(2);

  private reserve(lamps: number): void {
    if (lamps <= this.colors.length / 4) return;
    let cap = Math.max(64, this.colors.length / 4);
    while (cap < lamps) cap *= 2;
    const positions = new Float64Array(cap * 3);
    const colors = new Uint8Array(cap * 4);
    const radii = new Float32Array(cap);
    positions.set(this.positions.subarray(0, this.count * 3));
    colors.set(this.colors.subarray(0, this.count * 4));
    radii.set(this.radii.subarray(0, this.count));
    this.positions = positions;
    this.colors = colors;
    this.radii = radii;
  }

  clear(): void {
    this.count = 0;
  }

  /** Two lamps `forward` metres ahead of (lon, lat) facing `bearing`; `widen` and `raise` follow the body's boosts.
   *  `base` is the height under the lamps (a car's own, which in a tunnel is not the ground's); the ground by default. */
  add(lon: number, lat: number, bearing: number, forward: number, alpha: number, widen = 1, raise = 1, base?: number): void {
    this.reserve(this.count + 2);
    for (let side = -1; side <= 1; side += 2) {
      offset(lon, lat, bearing, forward, side * LAMP_SPACING * widen, this.spot, 0);
      const n = this.count++;
      this.positions[n * 3] = this.spot[0];
      this.positions[n * 3 + 1] = this.spot[1];
      this.positions[n * 3 + 2] = LAMP_HEIGHT * raise + (base ?? groundZ(this.spot[0], this.spot[1]));
      this.radii[n] = LAMP_RADIUS * widen;
      this.colors[n * 4] = LAMP_COLOR[0];
      this.colors[n * 4 + 1] = LAMP_COLOR[1];
      this.colors[n * 4 + 2] = LAMP_COLOR[2];
      this.colors[n * 4 + 3] = alpha;
    }
  }

  /** The nose of each car of a head or single buffer; `widen`/`raise` are that kind's body boosts, so the lamps stay on
   *  the nose corners of a widened body. */
  addCars(cars: CarBuffers, widen = 1, raise = 1): void {
    if (cars.variant !== 'head' && cars.variant !== 'single') return;
    for (let n = 0; n < cars.count; n++) {
      const bearing = -cars.orientations[n * 3 + 1]; // yawFor(b) = -b
      const forward = cars.lengths[n] / 2 + 0.2;
      // on the nose of the car as it is drawn: its height, raised or lowered by its tilt
      const base = cars.positions[n * 3 + 2] + forward * Math.tan((cars.orientations[n * 3 + 2] * Math.PI) / 180);
      this.add(cars.positions[n * 3], cars.positions[n * 3 + 1], bearing, forward, cars.colors[n * 4 + 3], widen, raise, base);
    }
  }

  /** Shapes level: the glyph is `pixels` long and centred on the vehicle, so the nose is half of that ahead. */
  addShapes(vs: Vehicle[], metresPerPixel: number): void {
    for (const v of vs) {
      if (v.alpha >= 0.05) this.add(v.lon, v.lat, shapeBearing(v, metresPerPixel), (lengthFor(v.mode) / 2) * metresPerPixel, Math.round(v.alpha * 255));
    }
  }
}

/** Ground metres per screen pixel at a zoom and latitude (512 px tiles). */
export function metresPerPixel(zoom: number, lat: number): number {
  return (78271.517 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;
}

/** The vehicles that carry a line label. `data` is a new array (and `version` rises) only when the set or its order
 *  changes, which is what deck.gl needs to rebuild the text; per-frame cost is one comparison pass, no allocation. */
export class Labels {
  data: Vehicle[] = [];
  version = 0;
  private next: Vehicle[] = [];
  // what `data` showed: Vehicle objects are reused, so their id and line are compared against these copies
  private ids: string[] = [];
  private lines: string[] = [];

  update(vs: Vehicle[], zoom: number): boolean {
    const next = this.next;
    next.length = 0;
    for (const v of vs) if (v.line && (v.mode !== 'bus' || zoom >= BUS_LABEL_ZOOM)) next.push(v);
    let same = this.ids.length === next.length && this.data.length === next.length;
    // identity too: Live replaces the Vehicle object of a re-added trip, and a label must follow the new one
    for (let i = 0; same && i < next.length; i++) same = this.data[i] === next[i] && this.ids[i] === next[i].id && this.lines[i] === next[i].line;
    if (same) return false;
    this.data = next.slice();
    this.ids.length = this.lines.length = next.length;
    for (let i = 0; i < next.length; i++) {
      this.ids[i] = next[i].id;
      this.lines[i] = next[i].line;
    }
    this.version++;
    return true;
  }
}

/** Half the drawn body width of a mode's vehicle in screen pixels at the models level (real width times the boost). */
export function bodyHalfWidthPx(mode: Mode, zoom: number, lat: number): number {
  const kind = kindFor(mode);
  return (widthOf(kind) * widthBoost(kind, zoom)) / metresPerPixel(zoom, lat) / 2;
}

type PickVehicle = Pick<Vehicle, 'id' | 'lon' | 'lat' | 'mode' | 'alpha'> &
  Partial<Pick<Vehicle, 'dims' | 'geom' | 'drawDist' | 'legLo' | 'legHi'>>;

const carDist = { d: new Float64Array(16) };
const carPose: Pose = { lon: 0, lat: 0, bearing: 0 };

/** The screen point `dist` metres along the geometry (clamped to its ends). */
function pointAlong(geom: PathGeom, dist: number, project: (lon: number, lat: number) => { x: number; y: number }) {
  geom.poseAt(dist, carPose);
  return project(carPose.lon, carPose.lat);
}

/**
 * Pickable vehicles as screen candidates, written into `out` (objects reused). Faded-out vehicles are skipped. Returns the count.
 * A vehicle is one point (its drawn position), except at the models level (`cars`) for one of several cars: then its
 * body is the polyline from the front end (half a car ahead of the first car centre) through every car centre to the
 * rear end (half a car behind the last), one segment candidate per stretch, so a click anywhere on the train, between
 * its cars too, is at the distance to the body's centreline. `pickNearest` counts a vehicle once however many of its
 * stretches are near. `reachOf` (models level) gives a mode's half drawn width in pixels, stored as the candidate's `reach`.
 */
export function fillCandidates(
  vs: PickVehicle[],
  project: (lon: number, lat: number) => { x: number; y: number },
  out: Candidate[],
  cars = false,
  reachOf?: (mode: Mode) => number,
): number {
  let n = 0;
  let reach: number | undefined;
  const put = (id: string, rank: number, x: number, y: number, x2?: number, y2?: number) => {
    const c = out[n];
    if (c) {
      c.id = id;
      c.x = x;
      c.y = y;
      c.x2 = x2;
      c.y2 = y2;
      c.rank = rank;
      c.reach = reach;
      c.hw = c.hh = undefined; // the object may have held a label's box
    } else {
      out[n] = { id, x, y, x2, y2, rank, reach };
    }
    n++;
  };
  for (const v of vs) {
    if (v.alpha < 0.05) continue;
    const rank = MODE_RANK[v.mode];
    reach = cars && reachOf ? reachOf(v.mode) : undefined;
    if (cars && v.dims && v.geom && v.dims.cars > 1) {
      if (carDist.d.length < v.dims.cars) carDist.d = new Float64Array(v.dims.cars);
      const k = carDistances(v.drawDist ?? 0, v.geom.length, v.dims, carDist.d);
      const half = carLengthOn(v.geom.length, v.dims) / 2;
      // the body from the front end to the rear end, as k + 1 stretches between k + 2 points along the path
      const first = pointAlong(v.geom, carDist.d[0] + half, project);
      let px = first.x;
      let py = first.y;
      for (let i = 0; i <= k; i++) {
        const next = pointAlong(v.geom, i < k ? carDist.d[i] : carDist.d[k - 1] - half, project);
        put(v.id, rank, px, py, next.x, next.y);
        px = next.x;
        py = next.y;
      }
    } else {
      const p = project(v.lon, v.lat);
      put(v.id, rank, p.x, p.y);
    }
  }
  return n;
}

/** The mesh and accessors of one (kind, variant) pair, created once so deck receives the same objects every frame. */
class MeshSet {
  readonly mesh: ReturnType<typeof forDeck>;
  widen = 1;
  raise = 1;
  private orientation = [0, 0, 0] as [number, number, number];
  private scale = [1, 1, 1] as [number, number, number];

  constructor(readonly cars: CarBuffers) {
    this.mesh = forDeck(carMesh(cars.kind, cars.variant));
  }

  getOrientation = (_: unknown, { index }: { index: number }) => {
    const o = this.cars.orientations;
    this.orientation[0] = o[index * 3];
    this.orientation[1] = o[index * 3 + 1];
    this.orientation[2] = o[index * 3 + 2];
    return this.orientation;
  };

  // the mesh is in metres at the kind's nominal length: Y stretches to the real car (close to 1), X and Z take the boosts
  getScale = (_: unknown, { index }: { index: number }) => {
    this.scale[0] = this.widen;
    this.scale[1] = this.cars.lengths[index] / NOMINAL[this.cars.kind];
    this.scale[2] = this.raise;
    return this.scale;
  };
}

function forDeck(m: ColoredMesh) {
  return {
    attributes: {
      positions: { value: m.positions, size: 3 },
      normals: { value: m.normals, size: 3 },
      colors: { value: m.colors, size: 3 }, // 0..1, multiplied by the instance colour in deck's shader
    },
    indices: { value: m.indices, size: 1 },
  };
}

type Target = number[];

/** Draws vehicles on top of the map with deck.gl: glowing dots, then oriented shapes with line numbers. */
export class Vehicles {
  private overlay = new MapboxOverlay({ interleaved: false, layers: [] });
  private buffers = new VehicleBuffers();
  private lvl: Level = 'dots';
  private seen = false;
  private frame = 0;
  // the vehicles of the last drawing, copied: the caller's list may be rewritten (Live reuses its array). Two arrays
  // taken in turn, so the dots layers see a new `data` reference each drawing (deck re-reads length and attributes then)
  private lists: [Vehicle[], Vehicle[]] = [[], []];
  private current: Vehicle[] = this.lists[0];
  private mpp = 1; // metres per pixel at the map centre, shapes level
  private zoom = 0; // the last update's zoom and the map centre's latitude, for the body widths
  private mpLat = 46.4;
  private labels = new Labels();
  private declutter = new Declutter();
  private projector = new ScreenProjector();
  private labelWidths = new Float32Array(0);
  private widthsFor = -1; // the Labels version the widths were measured for
  private widthsEpoch = -1; // and the font epoch
  private labelRise = [0, -LABEL_RISE] as [number, number];
  private selectedRise = [0, -SELECTED_LABEL_RISE] as [number, number];
  private selectedLabel: string | null = null;
  private atlas = drawAtlas();
  private edgeAtlas = drawAtlas(EDGE_PAD);
  private overImagery = false;
  private ink: [number, number, number] = tokenColor('--color-ink', [240, 243, 247]);
  private paper: [number, number, number] = tokenColor('--color-paper', [27, 30, 36]);
  private ringFor: Vehicle | undefined;
  private ringData: Vehicle[] = [];
  private scene = new CarScene();
  private track = new Track();
  private trackLight = 1;
  private sleeperO = [0, 0, 0] as [number, number, number];
  private sleeperS = [1, 1, 1] as [number, number, number];
  private sleeperOrientation = (_: unknown, { index }: { index: number }) => {
    const o = this.track.sleepers.orientations;
    this.sleeperO[0] = o[index * 3];
    this.sleeperO[1] = o[index * 3 + 1];
    this.sleeperO[2] = o[index * 3 + 2];
    return this.sleeperO;
  };
  private sleeperScale = (_: unknown, { index }: { index: number }) => {
    const s = this.track.sleepers.scales;
    this.sleeperS[0] = s[index * 3];
    this.sleeperS[1] = s[index * 3 + 1];
    this.sleeperS[2] = s[index * 3 + 2];
    return this.sleeperS;
  };
  // boats are always single units: no head, middle or tail meshes for them
  private sets = this.scene.buffers.filter((b) => b.kind !== 'boat' || b.variant === 'single').map((b) => new MeshSet(b));
  private inkRing: [number, number, number, number] = [0, 0, 0, 255];
  // the selected vehicle's centreline at the models level, for placing its label (see BodyLine)
  private body = new BodyLine();
  private bodyFor: Vehicle | undefined;
  // created once; setSun changes their fields in place (DirectionalLight keeps its direction as a plain field and the
  // effect hands the same objects to every layer each draw)
  private ambientLight = new AmbientLight({ color: [255, 255, 255], intensity: 1 });
  private sunLight = new DirectionalLight({ color: LIGHT_COLOR, intensity: 1, direction: [0, 0, -1] });
  // a fixed fill light from above that takes over as the sun goes down
  private fillLight = new DirectionalLight({ color: LIGHT_COLOR, intensity: 0, direction: FILL_DIRECTION });
  private lighting = new LightingEffect({ ambient: this.ambientLight, sun: this.sunLight, fill: this.fillLight });
  private sunMinute = NaN;
  private sunLon = NaN;
  private sunLat = NaN;
  private night = false;
  private lamps = new Headlights();
  // what the last drawing was made of: `still` compares the next call with it
  private drawnVehiclesAt = new Drawn();
  private drawnCam = { lng: NaN, lat: NaN, zoom: NaN, bearing: NaN, pitch: NaN, w: NaN, h: NaN };
  private drawnAt = -Infinity; // performance.now() of the last drawing
  private drawnSelected: string | null = null;
  private drawnOverImagery = false;
  private drawnUnder: unknown[] = [];
  private drawnGround = -1; // the ground epoch of the last drawing (see lib/ground.ts)
  private drawnNight = false;

  constructor(private map: MapLibreMap) {
    map.addControl(this.overlay);
    this.overlay.setProps({ effects: [this.lighting] });
    this.inkRing = [...this.ink, 255];
    this.buffers.edgeRgb = tokenColor('--color-map-bg', [20, 23, 28]);
  }

  /** Over aerial imagery (true) dots, 2D shapes and the selection ring get a dark outline, so they read on bright ground.
   *  The 3D models and the labels (which have their plate) are the same either way. Takes effect at the next `update`. */
  setOverImagery(on: boolean): void {
    this.overImagery = on;
  }

  /** Lights the 3D models from the sun over the map centre (`lng`, `lat`, which the caller already has) at `utcMs`;
   *  recomputed at most once per minute, or sooner when the centre has moved more than a degree. */
  setSun(utcMs: number, lng: number, lat: number): void {
    const minute = Math.floor(utcMs / 60000);
    if (minute === this.sunMinute && Math.abs(lng - this.sunLon) <= 1 && Math.abs(lat - this.sunLat) <= 1) return;
    this.sunMinute = minute;
    this.sunLon = lng;
    this.sunLat = lat;
    const sun = sunPosition(utcMs, lat, lng);
    const light = lightFor(sun);
    // the flat track is not lit by deck: it takes the light an upward face of the models gets
    this.trackLight = faceMultiplier(sun.altitude, [0, 0, 1], light.direction);
    this.sunLight.direction[0] = light.direction[0];
    this.sunLight.direction[1] = light.direction[1];
    this.sunLight.direction[2] = light.direction[2];
    this.sunLight.intensity = light.sunIntensity;
    this.ambientLight.intensity = light.ambient;
    this.fillLight.intensity = light.fillIntensity;
    this.night = light.night;
  }

  /** The label strings last given to the text layer (debug hook). */
  labelText(): string[] {
    return this.labels.data.map((v) => v.line);
  }

  /** Where each label's vehicle is, lon and lat rounded to 5 decimals (debug hook). */
  labelPoints(): [string, number, number][] {
    return this.labels.data.map((v) => [v.line, Math.round(v.lon * 1e5) / 1e5, Math.round(v.lat * 1e5) / 1e5]);
  }

  /** A copy of the vehicles drawn last (debug hook). */
  drawnVehicles(): Vehicle[] {
    return this.current.slice();
  }

  level(): Level {
    return this.lvl;
  }

  /**
   * Whether drawing now would give the picture already on screen: the camera has not moved, nothing but time has
   * changed, and no vehicle is `STILL_PX` from where it is drawn. Then nothing is handed to deck, which neither
   * rewrites its attributes nor repaints. Seen from far that is most frames: a train at 200 km/h moves a pixel in
   * four seconds at zoom 8. Never at the models level, where a vehicle moves pixels per frame and the light, the
   * formations change by themselves; never while a label is held (see Declutter); and a still
   * picture is drawn again after `STILL_MAX_MS` whatever happens. A camera that moves draws every frame, as before:
   * the labels are thinned for where they are on screen.
   */
  private still(vs: Vehicle[], zoom: number, selected: string | null, lvl: Level, centre: { lng: number; lat: number }): boolean {
    const map = this.map;
    const canvas = map.getCanvas();
    const bearing = map.getBearing();
    const pitch = map.getPitch();
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const now = performance.now();
    const cam = this.drawnCam;
    const pxLon = (512 * 2 ** zoom) / 360; // screen pixels of a degree east at the centre of the view; north is 1 / cos(lat) more
    const still =
      this.seen &&
      lvl !== 'models' &&
      lvl === this.lvl &&
      centre.lng === cam.lng &&
      centre.lat === cam.lat &&
      zoom === cam.zoom &&
      bearing === cam.bearing &&
      pitch === cam.pitch &&
      w === cam.w &&
      h === cam.h &&
      selected === this.drawnSelected &&
      this.overImagery === this.drawnOverImagery &&
      this.under === this.drawnUnder &&
      groundEpoch() === this.drawnGround &&
      // the labels and the headlights are drawn from the shapes level on
      (lvl === 'dots' || (!this.declutter.holding && this.widthsEpoch === widthEpoch && this.night === this.drawnNight)) &&
      now - this.drawnAt < STILL_MAX_MS &&
      !this.drawnVehiclesAt.differs(vs, pxLon, pxLon / Math.cos((centre.lat * Math.PI) / 180), STILL_PX / nearScale(pitch));
    if (still) return true;
    cam.lng = centre.lng;
    cam.lat = centre.lat;
    cam.zoom = zoom;
    cam.bearing = bearing;
    cam.pitch = pitch;
    cam.w = w;
    cam.h = h;
    this.drawnAt = now;
    this.drawnSelected = selected;
    this.drawnOverImagery = this.overImagery;
    this.drawnUnder = this.under;
    this.drawnGround = groundEpoch();
    this.drawnNight = this.night;
    this.drawnVehiclesAt.record(vs);
    return false;
  }

  /** Draws the vehicles of this frame, unless the picture on screen is still the right one (see `still`). */
  update(vs: Vehicle[], zoom: number, selected: string | null): void {
    groundFrame(this.map);
    const centre = this.map.getCenter();
    const lvl = levelFor(zoom, this.seen ? this.lvl : null);
    if (this.still(vs, zoom, selected, lvl, centre)) return;
    this.lvl = lvl;
    this.zoom = zoom;
    this.mpLat = centre.lat;
    this.seen = true;
    const frame = ++this.frame;
    const list = this.lists[frame & 1];
    list.length = vs.length;
    for (let i = 0; i < vs.length; i++) list[i] = vs[i];
    this.current = list;
    vs = list;

    const sel = selected === null ? undefined : vs.find((v) => v.id === selected);
    if (sel !== this.ringFor) {
      this.ringFor = sel;
      this.ringData = sel ? [sel] : []; // Vehicle objects are reused, so the array only changes with the selection
    }
    const models = this.lvl === 'models';
    this.mpp = metresPerPixel(zoom, this.mpLat);
    // at the models level the selection has no ring; its label is placed clear of the body
    this.bodyFor = models && sel && sel.alpha >= 0.05 ? sel : undefined;
    if (this.bodyFor) this.body.fill(this.bodyFor);
    const inkRing = this.inkRing;
    const ringProps = {
      pickable: false,
      radiusUnits: 'pixels' as const,
      radiusMinPixels: 0,
      billboard: true,
      parameters: { depthCompare: 'always' as const },
      filled: false,
      stroked: true,
      extensions: CONSTANT_PIXELS,
      lineWidthUnits: 'pixels' as const,
      data: this.ringData,
      getPosition: this.positionOf,
      getRadius: this.ringRadius,
      updateTriggers: { getPosition: frame, getRadius: frame },
    };
    // over imagery the near-white ring gets a dark one under it, a pixel wider each side
    const ringEdge = this.overImagery
      ? [new ScatterplotLayer<Vehicle>({ ...ringProps, id: 'selected-edge', getLineWidth: 4, getLineColor: this.buffers.edgeRgb })]
      : [];
    const ring = new ScatterplotLayer<Vehicle>({ ...ringProps, id: 'selected', getLineWidth: 2, getLineColor: inkRing });

    if (this.lvl === 'dots') {
      this.setLayers([...this.dotLayers(vs, frame), ...ringEdge, ring]);
      return;
    }

    this.labels.update(vs, zoom);
    this.selectedLabel = selected;
    this.placeLabels(zoom);
    this.setLayers([
        ...(this.lvl === 'models' ? this.meshLayers(vs, frame, zoom) : this.shapeLayers(vs, frame)),
        ...this.headlights(vs, frame, zoom),
        new TextLayer<Vehicle>({
          id: 'labels',
          data: this.labels.data,
          pickable: false,
          parameters: { depthCompare: 'always' as const },
          getPosition: this.positionOf,
          getText: (v) => v.line,
          getSize: 12,
          sizeUnits: 'pixels',
          fontFamily: LABEL_FONT,
          fontWeight: 600,
          // the atlas takes every character the labels use ("Zürich", "É"); recomputed only when the labels change
          characterSet: 'auto',
          extensions: CONSTANT_PIXELS,
          getColor: (v: Vehicle, { target, index }: { target: Target; index: number }) => {
            target[0] = this.ink[0];
            target[1] = this.ink[1];
            target[2] = this.ink[2];
            target[3] = this.declutter.shown[index] ? 255 * v.alpha : 0; // thinned labels are drawn clear
            return target as unknown as Uint8ClampedArray;
          },
          background: true,
          getBackgroundColor: (v: Vehicle, { target, index }: { target: Target; index: number }) => {
            target[0] = this.paper[0];
            target[1] = this.paper[1];
            target[2] = this.paper[2];
            target[3] = this.declutter.shown[index] ? 230 * v.alpha : 0;
            return target as unknown as Uint8ClampedArray;
          },
          backgroundPadding: [LABEL_PAD_X, 1],
          getPixelOffset: (v: Vehicle) => (v.id === this.selectedLabel ? this.selectedRise : this.labelRise),
          getTextAnchor: 'middle',
          getAlignmentBaseline: 'center',
          updateTriggers: { getText: this.labels.version, getPosition: frame, getColor: frame, getBackgroundColor: frame, getPixelOffset: models && selected ? frame : selected },
        }),
        ...(models ? [] : [...ringEdge, ring]),
    ]);
  }

  /** Decides which labels are drawn: projects each to the screen and thins the overlapping ones (see Declutter). */
  private placeLabels(zoom: number): void {
    const data = this.labels.data;
    const n = data.length;
    const d = this.declutter;
    d.reserve(n);
    d.n = n;
    if (this.widthsFor !== this.labels.version || this.widthsEpoch !== widthEpoch) {
      this.widthsFor = this.labels.version;
      this.widthsEpoch = widthEpoch;
      if (this.labelWidths.length < n) this.labelWidths = new Float32Array(Math.max(64, 2 * n));
      for (let i = 0; i < n; i++) this.labelWidths[i] = labelWidth(data[i].line);
    }
    const map = this.map;
    const centre = map.getCenter();
    const canvas = map.getCanvas();
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    this.projector.setView(centre.lng, centre.lat, zoom, map.getBearing(), map.getPitch(), w, h, groundBase());
    const sel = this.selectedLabel;
    for (let i = 0; i < n; i++) {
      const v = data[i];
      d.ids[i] = v.id;
      d.w[i] = this.labelWidths[i];
      d.h[i] = LABEL_BOX_H;
      d.rank[i] = v.id === sel ? -1 : (LABEL_RANK[v.mode] ?? 3);
      if (this.projector.project(v.lon, v.lat, vehicleZ(v))) {
        const px = this.projector.x;
        const py = this.projector.y;
        if (v.id === sel) {
          this.placeSelectedLabel(v, this.labelWidths[i], zoom);
          d.x[i] = px + this.selectedRise[0];
          d.y[i] = py + this.selectedRise[1];
        } else {
          d.x[i] = px;
          d.y[i] = py - LABEL_RISE;
        }
        d.dist[i] = Math.hypot(px - w / 2, py - h / 2);
      } else {
        d.x[i] = -1e6; // behind the camera
        d.y[i] = -1e6;
        d.dist[i] = 1e6;
      }
    }
    d.ids.length = n;
    d.run(performance.now(), w, h);
  }

  /** Sets `selectedRise`: above the vehicle, clear of the selection ring; at the models level clear of the body, above it
   *  where the body runs sideways and beside it where it runs up and down on screen. Leaves the projector's point as it found it. */
  private placeSelectedLabel(v: Vehicle, boxW: number, zoom: number): void {
    const r = this.selectedRise;
    r[0] = 0;
    r[1] = -SELECTED_LABEL_RISE;
    const o = this.body;
    if (this.bodyFor !== v || o.count < 2) return;
    const p = this.projector;
    if (!p.project(o.points[0], o.points[1], groundZ(o.points[0], o.points[1]))) return;
    const ax = p.x;
    const ay = p.y;
    const last = (o.count - 1) * 2;
    if (!p.project(o.points[last], o.points[last + 1], groundZ(o.points[last], o.points[last + 1]))) return;
    const kind = kindFor(v.mode);
    const half = (widthOf(kind) * widthBoost(kind, zoom)) / this.mpp / 2;
    labelOffset(ax - p.x, ay - p.y, half, boxW, LABEL_BOX_H, SELECTED_LABEL_GAP, SELECTED_LABEL_RISE, r);
  }

  /** The label boxes drawn in the last frame, in screen pixels (debug hook). */
  labelBoxes(): { line: string; id: string; x0: number; y0: number; x1: number; y1: number }[] {
    const d = this.declutter;
    const out: { line: string; id: string; x0: number; y0: number; x1: number; y1: number }[] = [];
    this.labels.data.forEach((v, i) => {
      if (!d.shown[i]) return;
      out.push({ line: v.line, id: v.id, x0: d.x[i] - d.w[i] / 2, y0: d.y[i] - d.h[i] / 2, x1: d.x[i] + d.w[i] / 2, y1: d.y[i] + d.h[i] / 2 });
    });
    return out;
  }

  private layers: { id: string; props: { data?: unknown } }[] = [];

  /** Where a vehicle is drawn: the middle car, or the middle of the two middle cars, as models (the average of all cars
   *  would sit inside a bend); its own position otherwise (debug hook). */
  drawnPoint(id: string): { lon: number; lat: number } | null {
    const v = this.current.find((x) => x.id === id);
    if (!v) return null;
    if (this.lvl !== 'models') return { lon: v.lon, lat: v.lat };
    const at = this.current.indexOf(v);
    const pts: [number, number][] = [];
    for (const c of this.scene.buffers) {
      for (let i = 0; i < c.count; i++) if (c.owner[i] === at) pts.push([c.positions[i * 3], c.positions[i * 3 + 1]]);
    }
    if (pts.length === 0) return null;
    const mean = pts.reduce((m, p) => [m[0] + p[0] / pts.length, m[1] + p[1] / pts.length], [0, 0]);
    pts.sort((p, q) => Math.hypot(p[0] - mean[0], p[1] - mean[1]) - Math.hypot(q[0] - mean[0], q[1] - mean[1]));
    const mid = pts.slice(0, pts.length % 2 ? 1 : 2);
    return { lon: mid.reduce((n, p) => n + p[0], 0) / mid.length, lat: mid.reduce((n, p) => n + p[1], 0) / mid.length };
  }

  /** How many items each layer of the last frame drew, by layer id (debug hook: which representation is on screen). */
  drawn(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const l of this.layers) counts[l.id] = (l.props.data as { length: number } | undefined)?.length ?? 0;
    return counts;
  }

  private under: unknown[] = [];

  /** Layers drawn under the vehicles in the same overlay (the stops), from the next `update` on. They are not counted by `drawn`. */
  setUnderlay(layers: unknown[]): void {
    this.under = layers;
  }

  private setLayers(layers: { id: string; props: { data?: unknown } }[]): void {
    this.layers = layers;
    this.overlay.setProps({ layers: (this.under.length ? [...this.under, ...layers] : layers) as never });
  }

  /** The 2D shapes, with a dark edge layer under them over imagery. */
  private shapeLayers(vs: Vehicle[], frame: number) {
    const b = this.buffers;
    b.fill(vs, this.mpp);
    const layer = (id: string, colors: Uint8Array, atlas: HTMLCanvasElement, mapping: typeof ICON_MAPPING, sizeScale: number) =>
      new IconLayer({
        id,
        data: {
          length: b.count,
          attributes: {
            getPosition: { value: b.positions, size: 3 },
            getAngle: { value: b.angles, size: 1 },
            getSize: { value: b.sizes, size: 1 },
            getColor: { value: colors, size: 4, normalized: true },
          },
        } as never,
        pickable: false,
        billboard: false, // lies flat on the map and turns with its heading; the extension keeps its length constant on screen
        extensions: CONSTANT_PIXELS,
        sizeUnits: 'pixels',
        sizeScale,
        iconAtlas: atlas as unknown as string,
        iconMapping: mapping,
        getIcon: () => 'bar',
        updateTriggers: { getPosition: frame, getAngle: frame, getSize: frame, getColor: frame },
      });
    const shapes = layer('shapes', b.colors, this.atlas, ICON_MAPPING, 1);
    return this.overImagery ? [layer('shapes-edge', b.edgeColors, this.edgeAtlas, EDGE_MAPPING, EDGE_SCALE), shapes] : [shapes];
  }

  /** One mesh layer (body and windows in one mesh) per kind and variant, from one walk over the vehicles. */
  /**
   * The track under the trains (see Track): shoulders, then ballast, then sleepers, then rails, each over the last.
   * Only for trains near the view; sleepers only where they are a few pixels apart, near the centre of the view.
   */
  private trackLayers(vs: Vehicle[], frame: number, zoom: number): (PathLayer | SimpleMeshLayer)[] {
    const track = this.track;
    track.clear();
    if (!groundOn()) return []; // rails are for relief: on a flat map the trains run on the map's own railway lines
    track.setLight(this.trackLight);
    const bounds = this.map.getBounds();
    const pad = TRACK_REACH_M / M_PER_DEG + 0.01;
    const west = bounds.getWest() - pad;
    const east = bounds.getEast() + pad;
    const south = bounds.getSouth() - pad;
    const north = bounds.getNorth() + pad;
    const centre = this.map.getCenter();
    const sleepers = this.mpp <= SLEEPER_MAX_MPP ? { lon: centre.lng, lat: centre.lat, radius: SLEEPER_RADIUS_PX * this.mpp } : null;
    for (const v of vs) {
      if (v.alpha < 0.05 || v.lon < west || v.lon > east || v.lat < south || v.lat > north) continue;
      const rail = railOf(v);
      if (!rail) continue;
      const half = trainLength(v.dims) / 2;
      track.add(rail, v.mode, v.drawDist - half, v.drawDist + half, v.alpha, groundZ, widthBoost(kindFor(v.mode), zoom), sleepers);
    }
    // painted in order, each over the last; the cars, drawn after with the depth test, stand on top
    const flat = { depthCompare: 'always' as const, depthWriteEnabled: false };
    const path = (id: string, b: PathBuffers, material: TrackMaterialKind) =>
      new PathLayer({
        id,
        extensions: TRACK_MATERIALS[material],
        data: {
          length: b.count,
          startIndices: b.startIndices,
          attributes: {
            getPath: { value: b.positions, size: 3 },
            getColor: { value: b.colors, size: 4, normalized: true },
            getWidth: { value: b.widths, size: 1 },
          },
        } as never,
        _pathType: 'open',
        pickable: false,
        widthUnits: 'meters',
        widthMinPixels: 1,
        parameters: flat,
        updateTriggers: { getPath: frame, getColor: frame, getWidth: frame },
      });
    const out: (PathLayer | SimpleMeshLayer)[] = [];
    if (track.ballast.count === 0) return out;
    out.push(path('track-shoulder', track.shoulder, 'shoulder'), path('track-ballast', track.ballast, 'ballast'));
    const sl = track.sleepers;
    if (sl.count > 0) {
      out.push(
        new SimpleMeshLayer({
          id: 'track-sleepers',
          data: {
            length: sl.count,
            attributes: {
              getPosition: { value: sl.positions, size: 3 },
              getColor: { value: sl.colors, size: 4, normalized: true },
            },
          } as never,
          // the layer builds one transform from these two: only accessors reach it, not binary attributes
          getOrientation: this.sleeperOrientation,
          getScale: this.sleeperScale,
          mesh: SLEEPER_MESH,
          pickable: false,
          material: CONCRETE,
          updateTriggers: { getPosition: frame, getColor: frame, getOrientation: frame, getScale: frame },
        }),
      );
    }
    out.push(path('track-rails', track.rails, 'rail'));
    return out;
  }

  private meshLayers(vs: Vehicle[], frame: number, zoom: number) {
    this.scene.fill(vs);
    const layers: (SimpleMeshLayer | PathLayer)[] = [];
    layers.push(...this.trackLayers(vs, frame, zoom));
    for (const set of this.sets) {
      const count = set.cars.count;
      if (count === 0) continue;
      set.widen = widthBoost(set.cars.kind, zoom);
      set.raise = heightBoost(set.cars.kind, zoom);
      // a new data object each frame: deck sees the count change through it. The mesh object is the cached one.
      const data = {
        length: count,
        attributes: {
          getPosition: { value: set.cars.positions, size: 3 },
          getColor: { value: set.cars.colors, size: 4, normalized: true },
        },
      };
      layers.push(
        new SimpleMeshLayer({
          id: `car-${set.cars.kind}-${set.cars.variant}`,
          data: data as never,
          mesh: set.mesh,
          pickable: false,
          material: MATERIAL,
          getOrientation: set.getOrientation,
          getScale: set.getScale,
          updateTriggers: { getPosition: frame, getColor: frame, getOrientation: frame, getScale: frame },
        }),
      );
    }
    return layers;
  }

  /** At night, two warm points at the nose of every leading car, added to the scene (additive, small). */
  private headlights(vs: Vehicle[], frame: number, zoom: number): ScatterplotLayer[] {
    if (!this.night) return [];
    const lamps = this.lamps;
    lamps.clear();
    if (this.lvl === 'models') {
      for (const set of this.sets) lamps.addCars(set.cars, widthBoost(set.cars.kind, zoom), heightBoost(set.cars.kind, zoom));
    } else {
      lamps.addShapes(vs, this.mpp);
    }
    if (lamps.count === 0) return [];
    return [
      new ScatterplotLayer({
        id: 'headlights',
        data: {
          length: lamps.count,
          attributes: {
            getPosition: { value: lamps.positions, size: 3 },
            getFillColor: { value: lamps.colors, size: 4, normalized: true },
            getRadius: { value: lamps.radii, size: 1 },
          },
        } as never,
        pickable: false,
        radiusUnits: 'meters',
        radiusMinPixels: LAMP_MIN_PIXELS,
        billboard: true,
        parameters: {
          blend: true,
          blendColorSrcFactor: 'src-alpha',
          blendColorDstFactor: 'one',
          blendAlphaSrcFactor: 'one',
          blendAlphaDstFactor: 'one-minus-src-alpha',
        },
        updateTriggers: { getPosition: frame, getFillColor: frame, getRadius: frame },
      }),
    ];
  }

  /** Screen points of the vehicles drawn last, and the boxes of their drawn labels (a click on a label picks its
   *  vehicle), for picking. Returns how many were written to `out`. */
  candidates(map: MapLibreMap, out: Candidate[]): number {
    let n = fillCandidates(this.current, (lon, lat) => map.project([lon, lat]), out, this.lvl === 'models', this.reachOf);
    if (this.lvl === 'dots') return n; // no labels there
    const d = this.declutter;
    const data = this.labels.data;
    for (let i = 0; i < d.n && i < data.length; i++) {
      const v = data[i];
      if (!d.shown[i] || v.alpha < 0.05) continue;
      const c = out[n] ?? (out[n] = { id: '', x: 0, y: 0, rank: 0 });
      c.id = v.id;
      c.x = d.x[i];
      c.y = d.y[i];
      c.x2 = c.y2 = c.reach = undefined;
      c.hw = d.w[i] / 2;
      c.hh = d.h[i] / 2;
      c.rank = MODE_RANK[v.mode];
      n++;
    }
    return n;
  }

  destroy(map: MapLibreMap): void {
    map.removeControl(this.overlay);
  }

  private reachOf = (mode: Mode) => bodyHalfWidthPx(mode, this.zoom, this.mpLat);

  private ringRadius = (v: Vehicle) => ringRadiusPx(this.lvl === 'dots' ? 'dots' : 'shapes', v.mode);

  /** The selection ring as last drawn: its radius in screen pixels and where it is centred (debug hook). */
  ring(): { id: string; radiusPx: number; lon: number; lat: number } | null {
    const v = this.ringFor;
    return v && this.lvl !== 'models' ? { id: v.id, radiusPx: ringRadiusPx(this.lvl as 'dots' | 'shapes', v.mode), lon: v.lon, lat: v.lat } : null;
  }

  private positionOf = (v: Vehicle, { target }: { target: Target }) => {
    target[0] = v.lon;
    target[1] = v.lat;
    target[2] = vehicleZ(v);
    return target as unknown as Float64Array;
  };

  private dotLayers(vs: Vehicle[], frame: number) {
    const colorWith = (alpha: number) => (v: Vehicle, { target }: { target: Target }) => {
      const c = v.rgb;
      target[0] = c[0];
      target[1] = c[1];
      target[2] = c[2];
      target[3] = alpha * v.alpha;
      return target as unknown as Uint8ClampedArray; // deck types colours as typed arrays; plain arrays work
    };
    const scale = dotScale(this.zoom);
    const common = {
      data: vs,
      pickable: false,
      radiusUnits: 'pixels' as const,
      billboard: true, // face the camera: round dots even on a pitched map
      extensions: CONSTANT_PIXELS, // and the same size low and high on a pitched screen
      getPosition: this.positionOf,
      updateTriggers: { getPosition: frame, getFillColor: frame, getRadius: frame },
    };
    return [
      new ScatterplotLayer<Vehicle>({
        ...common,
        id: 'glow',
        getRadius: (v: Vehicle) => radiusFor(v.mode) * scale.glow,
        getFillColor: colorWith(GLOW_ALPHA),
        parameters: {
          blend: true,
          blendColorSrcFactor: 'src-alpha',
          blendColorDstFactor: 'one',
          blendAlphaSrcFactor: 'one',
          blendAlphaDstFactor: 'one-minus-src-alpha',
        },
      }),
      new ScatterplotLayer<Vehicle>({
        ...common,
        id: 'core',
        getRadius: (v: Vehicle) => radiusFor(v.mode) * scale.core,
        getFillColor: colorWith(CORE_ALPHA),
        // over imagery a dark edge (deck centres the stroke on the radius edge, so the dot gives up half of it)
        ...(this.overImagery
          ? { stroked: true, lineWidthUnits: 'pixels' as const, getLineWidth: EDGE_DOT_PX, getLineColor: this.buffers.edgeRgb }
          : {}),
      }),
    ];
  }
}
