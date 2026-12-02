import { MapboxOverlay } from '@deck.gl/mapbox';
import { AmbientLight, DirectionalLight, LightingEffect } from '@deck.gl/core';
import { IconLayer, ScatterplotLayer, TextLayer } from '@deck.gl/layers';
import { SimpleMeshLayer } from '@deck.gl/mesh-layers';
import type { Map as MapLibreMap } from 'maplibre-gl';
import type { Mode, Vehicle } from './live';
import { MODE_RANK, type Candidate } from './pick';
import type { Pose } from './path';
import { carDistances, trainLength } from './chain';
import { bodyBoost, bodyMesh, glassMesh, kindFor, KINDS, VARIANTS, yawFor, type Kind, type Mesh, type Variant } from './meshes';
import { lighten, parseHex, radiusFor } from './palette';
import { levelFor, type Level } from './zoom';
import { offset } from './geo';
import { FILL_DIRECTION, lightFor, MATERIAL, sunPosition } from './sun';

const GLOW_SCALE = 2.5;
const GLOW_ALPHA = 0.18 * 255;
const CORE_ALPHA = 0.95 * 255;
const BUS_LABEL_ZOOM = 13;
const LABEL_OFFSET = 14; // px above the shape's centre

/** Shape length in pixels by mode. */
const LENGTH: Record<Mode, number> = { rail: 28, tram: 22, boat: 24, bus: 16, metro: 16, funicular: 16, cablecar: 16 };
const lengthFor = (mode: Mode) => LENGTH[mode] ?? LENGTH.bus;

const rgbCache = new Map<string, [number, number, number]>();
function rgb(hex: string): [number, number, number] {
  let c = rgbCache.get(hex);
  if (!c) rgbCache.set(hex, (c = parseHex(hex)));
  return c;
}

/** A design token resolved once to RGB through a canvas. */
function tokenColor(name: string, fallback: [number, number, number]): [number, number, number] {
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!ctx || !value) return fallback;
  const sentinel = '#010203';
  ctx.fillStyle = sentinel;
  ctx.fillStyle = value; // an unparsable value is ignored and leaves the sentinel
  if (ctx.fillStyle === sentinel) return fallback;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}

const ICON_W = 24;
const ICON_H = 64;
const NOSE = 20;

/** A square-ended bar with a pointed nose, white, pointing up (north). Tinted per vehicle through `mask`. */
function drawAtlas(): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = ICON_W;
  c.height = ICON_H;
  const ctx = c.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.moveTo(ICON_W / 2, 0);
    ctx.lineTo(ICON_W, NOSE);
    ctx.lineTo(ICON_W, ICON_H);
    ctx.lineTo(0, ICON_H);
    ctx.lineTo(0, NOSE);
    ctx.closePath();
    ctx.fill();
  }
  return c;
}
const ICON_MAPPING = { bar: { x: 0, y: 0, width: ICON_W, height: ICON_H, mask: true } };

/** Per-vehicle attributes for deck's binary mode. Arrays are reused between frames and grow by doubling. */
export class VehicleBuffers {
  count = 0;
  ids: string[] = [];
  positions = new Float32Array(0);
  angles = new Float32Array(0);
  sizes = new Float32Array(0);
  colors = new Uint8Array(0);

  fill(vs: Vehicle[]): void {
    if (vs.length * 4 > this.colors.length || this.colors.length === 0) {
      let cap = Math.max(256, this.colors.length / 4);
      while (cap < vs.length) cap *= 2;
      this.positions = new Float32Array(cap * 3);
      this.angles = new Float32Array(cap);
      this.sizes = new Float32Array(cap);
      this.colors = new Uint8Array(cap * 4);
    }
    this.count = vs.length;
    this.ids.length = vs.length;
    for (let i = 0; i < vs.length; i++) {
      const v = vs[i];
      const c = rgb(v.color);
      this.ids[i] = v.id;
      this.positions[i * 3] = v.lon;
      this.positions[i * 3 + 1] = v.lat;
      this.positions[i * 3 + 2] = 0;
      this.angles[i] = -v.bearing; // deck rotates counter-clockwise, bearings run clockwise
      this.sizes[i] = lengthFor(v.mode);
      this.colors[i * 4] = c[0];
      this.colors[i * 4 + 1] = c[1];
      this.colors[i * 4 + 2] = c[2];
      this.colors[i * 4 + 3] = Math.round(v.alpha * 255);
    }
  }
}

const SELECTED_LIGHTEN = 0.25;
const GLASS: [number, number, number, number] = [22, 28, 38, 255];
/** Length (metres) the unit-length mesh of each kind is shaped for; the instance scale stretches it to the real car. */
const NOMINAL: Record<Kind, number> = { railcar: 24, tramcar: 14, bus: 12, boat: 48, small: 12 };

/** A car's place in its train: boats and single units are `single`; otherwise the first car is the head. */
function variantOf(kind: Kind, index: number, cars: number): Variant {
  if (cars === 1 || kind === 'boat') return 'single';
  return index === 0 ? 'head' : index === cars - 1 ? 'tail' : 'middle';
}

/** Per-car attributes of one kind of vehicle: each car sits on its own point of the path and lies along its chord. */
export class CarBuffers {
  count = 0;
  owner = new Uint32Array(0); // index of the car's vehicle in the list passed to fill
  positions = new Float64Array(0);
  orientations = new Float32Array(0); // pitch, yaw, roll in degrees
  lengths = new Float32Array(0); // metres, shrunk with the train when a leg is short
  colors = new Uint8Array(0);
  glassColors = new Uint8Array(0); // the window colour with the same alpha as the body
  variants: Variant[] = []; // per car: head, middle, tail or single
  private dist = new Float64Array(16);
  private front: Pose = { lon: 0, lat: 0, bearing: 0 };
  private rear: Pose = { lon: 0, lat: 0, bearing: 0 };

  /** Writes the cars of the vehicles of `kind`, in path order (front car first); `selected` lightens that vehicle's body.
   *  With `only`, just the cars of that variant are written (a mesh layer draws one variant). */
  fill(vs: Vehicle[], kind: Kind, selected: string | null = null, only?: Variant): void {
    let need = 0;
    for (const v of vs) if (kindFor(v.mode) === kind) need += v.dims.cars;
    if (need > this.owner.length) {
      let cap = Math.max(64, this.owner.length);
      while (cap < need) cap *= 2;
      this.owner = new Uint32Array(cap);
      this.positions = new Float64Array(cap * 3);
      this.orientations = new Float32Array(cap * 3);
      this.lengths = new Float32Array(cap);
      this.colors = new Uint8Array(cap * 4);
      this.glassColors = new Uint8Array(cap * 4);
      this.variants.length = cap;
    }
    let n = 0;
    for (let vi = 0; vi < vs.length; vi++) {
      const v = vs[vi];
      if (kindFor(v.mode) !== kind) continue;
      const { dims } = v;
      if (this.dist.length < dims.cars) this.dist = new Float64Array(dims.cars);
      const cars = carDistances(v.drawDist, v.legLo, v.legHi, dims, this.dist);
      const full = trainLength(dims);
      const k = v.legHi - v.legLo < full ? (v.legHi - v.legLo) / full : 1;
      const length = dims.carLength * k;
      let c = rgb(v.body);
      if (v.id === selected) c = lighten(c, SELECTED_LIGHTEN);
      for (let i = 0; i < cars; i++) {
        const variant = variantOf(kind, i, cars);
        if (only !== undefined && variant !== only) continue;
        v.geom.poseAt(this.dist[i] + length / 2, this.front);
        v.geom.poseAt(this.dist[i] - length / 2, this.rear);
        const mx = (this.front.lon + this.rear.lon) / 2;
        const my = (this.front.lat + this.rear.lat) / 2;
        const dx = (this.front.lon - this.rear.lon) * Math.cos((my * Math.PI) / 180);
        const dy = this.front.lat - this.rear.lat;
        // the chord of the car's two ends; a car too short to have one keeps the path's heading
        const bearing = Math.hypot(dx, dy) > 1e-12 ? ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360 : this.front.bearing;
        this.owner[n] = vi;
        this.positions[n * 3] = mx;
        this.positions[n * 3 + 1] = my;
        this.positions[n * 3 + 2] = 0;
        this.orientations[n * 3] = 0;
        this.orientations[n * 3 + 1] = yawFor(bearing);
        this.orientations[n * 3 + 2] = 0;
        this.lengths[n] = length;
        this.colors[n * 4] = c[0];
        this.colors[n * 4 + 1] = c[1];
        this.colors[n * 4 + 2] = c[2];
        const alpha = Math.round(v.alpha * 255);
        this.colors[n * 4 + 3] = alpha;
        this.glassColors[n * 4] = GLASS[0];
        this.glassColors[n * 4 + 1] = GLASS[1];
        this.glassColors[n * 4 + 2] = GLASS[2];
        this.glassColors[n * 4 + 3] = alpha;
        this.variants[n] = variant;
        n++;
      }
    }
    this.count = n;
  }
}

const LAMP_COLOR: [number, number, number] = [255, 236, 196];
const LAMP_SPACING = 0.8; // metres either side of the centre line
const LAMP_HEIGHT = 1; // metres above the rails
const LAMP_RADIUS = 0.35; // metres
const LAMP_MIN_PIXELS = 1.5;
const SUN_COLOR: [number, number, number] = [255, 247, 235];

/** The two headlamps of every leading car (night only): reused typed arrays, grown by doubling. */
export class Headlights {
  count = 0;
  positions = new Float64Array(0); // lon, lat, height per lamp
  colors = new Uint8Array(0);
  private spot = new Float64Array(2);

  private reserve(lamps: number): void {
    if (lamps <= this.colors.length / 4) return;
    let cap = Math.max(64, this.colors.length / 4);
    while (cap < lamps) cap *= 2;
    const positions = new Float64Array(cap * 3);
    const colors = new Uint8Array(cap * 4);
    positions.set(this.positions.subarray(0, this.count * 3));
    colors.set(this.colors.subarray(0, this.count * 4));
    this.positions = positions;
    this.colors = colors;
  }

  clear(): void {
    this.count = 0;
  }

  /** Two lamps `forward` metres ahead of (lon, lat) facing `bearing`. */
  add(lon: number, lat: number, bearing: number, forward: number, alpha: number): void {
    this.reserve(this.count + 2);
    for (let side = -1; side <= 1; side += 2) {
      offset(lon, lat, bearing, forward, side * LAMP_SPACING, this.spot, 0);
      const n = this.count++;
      this.positions[n * 3] = this.spot[0];
      this.positions[n * 3 + 1] = this.spot[1];
      this.positions[n * 3 + 2] = LAMP_HEIGHT;
      this.colors[n * 4] = LAMP_COLOR[0];
      this.colors[n * 4 + 1] = LAMP_COLOR[1];
      this.colors[n * 4 + 2] = LAMP_COLOR[2];
      this.colors[n * 4 + 3] = alpha;
    }
  }

  /** The nose of each leading car (head or single) of a mesh set. */
  addCars(cars: CarBuffers): void {
    for (let n = 0; n < cars.count; n++) {
      if (cars.variants[n] !== 'head' && cars.variants[n] !== 'single') continue;
      const bearing = -cars.orientations[n * 3 + 1]; // yawFor(b) = -b
      this.add(cars.positions[n * 3], cars.positions[n * 3 + 1], bearing, cars.lengths[n] / 2 + 0.2, cars.colors[n * 4 + 3]);
    }
  }

  /** Shapes level: the glyph is `pixels` long and centred on the vehicle, so the nose is half of that ahead. */
  addShapes(vs: Vehicle[], metresPerPixel: number): void {
    for (const v of vs) if (v.alpha >= 0.05) this.add(v.lon, v.lat, v.bearing, (lengthFor(v.mode) / 2) * metresPerPixel, Math.round(v.alpha * 255));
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

type PickVehicle = Pick<Vehicle, 'id' | 'lon' | 'lat' | 'mode' | 'alpha'> &
  Partial<Pick<Vehicle, 'dims' | 'geom' | 'drawDist' | 'legLo' | 'legHi'>>;

const carDist = { d: new Float64Array(16) };
const carPose: Pose = { lon: 0, lat: 0, bearing: 0 };

/**
 * Pickable vehicles as screen points, written into `out` (objects reused). Faded-out vehicles are skipped. Returns the count.
 * With `cars` (the models level) every car centre is a candidate, so any car of a train picks the train; `pickNearest`
 * counts a vehicle once however many of its cars are near.
 */
export function fillCandidates(
  vs: PickVehicle[],
  project: (lon: number, lat: number) => { x: number; y: number },
  out: Candidate[],
  cars = false,
): number {
  let n = 0;
  const put = (id: string, lon: number, lat: number, rank: number) => {
    const p = project(lon, lat);
    const c = out[n];
    if (c) {
      c.id = id;
      c.x = p.x;
      c.y = p.y;
      c.rank = rank;
    } else {
      out[n] = { id, x: p.x, y: p.y, rank };
    }
    n++;
  };
  for (const v of vs) {
    if (v.alpha < 0.05) continue;
    const rank = MODE_RANK[v.mode];
    if (cars && v.dims && v.geom && v.dims.cars > 1) {
      if (carDist.d.length < v.dims.cars) carDist.d = new Float64Array(v.dims.cars);
      const k = carDistances(v.drawDist ?? 0, v.legLo ?? 0, v.legHi ?? 0, v.dims, carDist.d);
      for (let i = 0; i < k; i++) {
        v.geom.poseAt(carDist.d[i], carPose);
        put(v.id, carPose.lon, carPose.lat, rank);
      }
    } else {
      put(v.id, v.lon, v.lat, rank);
    }
  }
  return n;
}

/** The buffers, meshes and accessors of one (kind, variant) pair, created once so deck receives the same objects every frame. */
class MeshSet {
  readonly cars = new CarBuffers();
  readonly body: ReturnType<typeof forDeck>;
  readonly glass: ReturnType<typeof forDeck>;
  boost = 1;
  private orientation = [0, 0, 0] as [number, number, number];
  private scale = [1, 1, 1] as [number, number, number];

  constructor(
    readonly kind: Kind,
    readonly variant: Variant,
  ) {
    this.body = forDeck(bodyMesh(kind, NOMINAL[kind], variant));
    this.glass = forDeck(glassMesh(kind, NOMINAL[kind], variant));
  }

  getOrientation = (_: unknown, { index }: { index: number }) => {
    const o = this.cars.orientations;
    this.orientation[0] = o[index * 3];
    this.orientation[1] = o[index * 3 + 1];
    this.orientation[2] = o[index * 3 + 2];
    return this.orientation;
  };

  getScale = (_: unknown, { index }: { index: number }) => {
    this.scale[0] = this.scale[2] = this.boost;
    this.scale[1] = this.cars.lengths[index];
    return this.scale;
  };
}

function forDeck(m: Mesh) {
  return {
    attributes: { positions: { value: m.positions, size: 3 }, normals: { value: m.normals, size: 3 } },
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
  private current: Vehicle[] = [];
  private labels = new Labels();
  private atlas = drawAtlas();
  private ink: [number, number, number] = tokenColor('--color-ink', [240, 243, 247]);
  private paper: [number, number, number] = tokenColor('--color-paper', [27, 30, 36]);
  private ringFor: Vehicle | undefined;
  private ringData: Vehicle[] = [];
  private sets = KINDS.flatMap((k) => VARIANTS.filter((v) => k !== 'boat' || v === 'single').map((v) => new MeshSet(k, v)));
  private inkRing: [number, number, number, number] = [0, 0, 0, 255];
  // created once; setSun changes their fields in place (DirectionalLight keeps its direction as a plain field and the
  // effect hands the same objects to every layer each draw)
  private ambientLight = new AmbientLight({ color: [255, 255, 255], intensity: 1 });
  private sunLight = new DirectionalLight({ color: SUN_COLOR, intensity: 1, direction: [0, 0, -1] });
  // a fixed fill light from above that takes over as the sun goes down
  private fillLight = new DirectionalLight({ color: SUN_COLOR, intensity: 0, direction: FILL_DIRECTION });
  private lighting = new LightingEffect({ ambient: this.ambientLight, sun: this.sunLight, fill: this.fillLight });
  private sunMinute = NaN;
  private sunLon = NaN;
  private sunLat = NaN;
  private night = false;
  private lamps = new Headlights();

  constructor(private map: MapLibreMap) {
    map.addControl(this.overlay);
    this.overlay.setProps({ effects: [this.lighting] });
    this.inkRing = [...this.ink, 255];
  }

  /** Lights the 3D models from the sun over the map centre (`lng`, `lat`, which the caller already has) at `utcMs`;
   *  recomputed at most once per minute, or sooner when the centre has moved more than a degree. */
  setSun(utcMs: number, lng: number, lat: number): void {
    const minute = Math.floor(utcMs / 60000);
    if (minute === this.sunMinute && Math.abs(lng - this.sunLon) <= 1 && Math.abs(lat - this.sunLat) <= 1) return;
    this.sunMinute = minute;
    this.sunLon = lng;
    this.sunLat = lat;
    const light = lightFor(sunPosition(utcMs, lat, lng));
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

  level(): Level {
    return this.lvl;
  }

  update(vs: Vehicle[], zoom: number, selected: string | null): void {
    this.lvl = levelFor(zoom, this.seen ? this.lvl : null);
    this.seen = true;
    this.current = vs;
    const frame = ++this.frame;

    const sel = selected === null ? undefined : vs.find((v) => v.id === selected);
    if (sel !== this.ringFor) {
      this.ringFor = sel;
      this.ringData = sel ? [sel] : []; // Vehicle objects are reused, so the array only changes with the selection
    }
    const models = this.lvl === 'models';
    const inkRing = this.inkRing;
    const ring = new ScatterplotLayer<Vehicle>({
      id: 'selected',
      data: this.ringData,
      pickable: false,
      radiusUnits: models ? 'meters' : 'pixels',
      radiusMinPixels: models ? 14 : 0,
      billboard: true,
      parameters: { depthCompare: 'always' as const },
      filled: false,
      stroked: true,
      lineWidthUnits: 'pixels',
      getLineWidth: 2,
      getPosition: this.positionOf,
      getRadius: this.ringRadius,
      getLineColor: inkRing,
      updateTriggers: { getPosition: frame, getRadius: frame },
    });

    if (this.lvl === 'dots') {
      this.setLayers([...this.dotLayers(vs, frame), ring]);
      return;
    }

    this.labels.update(vs, zoom);
    this.setLayers([
        ...(this.lvl === 'models' ? this.meshLayers(vs, frame, selected, zoom) : [this.shapeLayer(vs, frame)]),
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
          fontFamily: "'Archivo Variable', 'Helvetica Neue', Arial, sans-serif",
          fontWeight: 600,
          getColor: (v: Vehicle, { target }: { target: Target }) => {
            target[0] = this.ink[0];
            target[1] = this.ink[1];
            target[2] = this.ink[2];
            target[3] = 255 * v.alpha;
            return target as unknown as Uint8ClampedArray;
          },
          background: true,
          getBackgroundColor: (v: Vehicle, { target }: { target: Target }) => {
            target[0] = this.paper[0];
            target[1] = this.paper[1];
            target[2] = this.paper[2];
            target[3] = 230 * v.alpha;
            return target as unknown as Uint8ClampedArray;
          },
          backgroundPadding: [3, 1],
          getPixelOffset: [0, -LABEL_OFFSET - 4],
          getTextAnchor: 'middle',
          getAlignmentBaseline: 'center',
          updateTriggers: { getText: this.labels.version, getPosition: frame, getColor: frame, getBackgroundColor: frame },
        }),
        ring,
    ]);
  }

  private counts: Record<string, number> = {};

  /** Where a vehicle is drawn: the middle car, or the middle of the two middle cars, as models (the average of all cars
   *  would sit inside a bend); its own position otherwise (debug hook). */
  drawnPoint(id: string): { lon: number; lat: number } | null {
    const v = this.current.find((x) => x.id === id);
    if (!v) return null;
    if (this.lvl !== 'models') return { lon: v.lon, lat: v.lat };
    const at = this.current.indexOf(v);
    const pts: [number, number][] = [];
    for (const set of this.sets) {
      const c = set.cars;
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
    return { ...this.counts };
  }

  private setLayers(layers: { id: string; props: { data?: unknown } }[]): void {
    const counts: Record<string, number> = {};
    for (const l of layers) counts[l.id] = (l.props.data as { length: number } | undefined)?.length ?? 0;
    this.counts = counts;
    this.overlay.setProps({ layers: layers as never });
  }

  private shapeLayer(vs: Vehicle[], frame: number) {
    const b = this.buffers;
    b.fill(vs);
    return new IconLayer({
      id: 'shapes',
      data: {
        length: b.count,
        attributes: {
          getPosition: { value: b.positions, size: 3 },
          getAngle: { value: b.angles, size: 1 },
          getSize: { value: b.sizes, size: 1 },
          getColor: { value: b.colors, size: 4, normalized: true },
        },
      } as never,
      pickable: false,
      billboard: false,
      sizeUnits: 'pixels',
      iconAtlas: this.atlas as unknown as string,
      iconMapping: ICON_MAPPING,
      getIcon: () => 'bar',
      updateTriggers: { getPosition: frame, getAngle: frame, getSize: frame, getColor: frame },
    });
  }

  /** Per kind and variant, a body layer and a window layer sharing one set of car buffers. */
  private meshLayers(vs: Vehicle[], frame: number, selected: string | null, zoom: number) {
    const layers: SimpleMeshLayer[] = [];
    for (const set of this.sets) {
      set.cars.fill(vs, set.kind, selected, set.variant);
      const count = set.cars.count;
      if (count === 0) continue;
      set.boost = bodyBoost(set.kind, zoom);
      const position = { value: set.cars.positions, size: 3 };
      const triggers = { getPosition: frame, getColor: frame, getOrientation: frame, getScale: frame };
      // a new data object each frame: deck sees the count change through it. The mesh objects are the cached ones.
      const body = {
        length: count,
        attributes: { getPosition: position, getColor: { value: set.cars.colors, size: 4, normalized: true } },
      };
      const glass = {
        length: count,
        attributes: { getPosition: position, getColor: { value: set.cars.glassColors, size: 4, normalized: true } },
      };
      const common = {
        pickable: false,
        material: MATERIAL,
        getOrientation: set.getOrientation,
        getScale: set.getScale,
        updateTriggers: triggers,
      };
      layers.push(
        new SimpleMeshLayer({ ...common, id: `body-${set.kind}-${set.variant}`, data: body as never, mesh: set.body }),
        new SimpleMeshLayer({ ...common, id: `glass-${set.kind}-${set.variant}`, data: glass as never, mesh: set.glass }),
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
      for (const set of this.sets) if (set.variant === 'head' || set.variant === 'single') lamps.addCars(set.cars);
    } else {
      const lat = this.map.getCenter().lat;
      lamps.addShapes(vs, metresPerPixel(zoom, lat));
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
          },
        } as never,
        pickable: false,
        radiusUnits: 'meters',
        radiusMinPixels: LAMP_MIN_PIXELS,
        getRadius: LAMP_RADIUS,
        billboard: true,
        parameters: {
          blend: true,
          blendColorSrcFactor: 'src-alpha',
          blendColorDstFactor: 'one',
          blendAlphaSrcFactor: 'one',
          blendAlphaDstFactor: 'one-minus-src-alpha',
        },
        updateTriggers: { getPosition: frame, getFillColor: frame },
      }),
    ];
  }

  /** Screen points of the vehicles drawn last, for picking. Returns how many were written to `out`. */
  candidates(map: MapLibreMap, out: Candidate[]): number {
    return fillCandidates(this.current, (lon, lat) => map.project([lon, lat]), out, this.lvl === 'models');
  }

  destroy(map: MapLibreMap): void {
    map.removeControl(this.overlay);
  }

  private ringRadius = (v: Vehicle) =>
    this.lvl === 'models'
      ? trainLength(v.dims) / 2 + 4
      : (this.lvl === 'dots' ? radiusFor(v.mode) : lengthFor(v.mode) / 2) + 3;

  private positionOf = (v: Vehicle, { target }: { target: Target }) => {
    target[0] = v.lon;
    target[1] = v.lat;
    target[2] = 0;
    return target as unknown as Float64Array;
  };

  private dotLayers(vs: Vehicle[], frame: number) {
    const colorWith = (alpha: number) => (v: Vehicle, { target }: { target: Target }) => {
      const c = rgb(v.color);
      target[0] = c[0];
      target[1] = c[1];
      target[2] = c[2];
      target[3] = alpha * v.alpha;
      return target as unknown as Uint8ClampedArray; // deck types colours as typed arrays; plain arrays work
    };
    const common = {
      data: vs,
      pickable: false,
      radiusUnits: 'pixels' as const,
      billboard: true, // face the camera: round dots even on a pitched map
      getPosition: this.positionOf,
      updateTriggers: { getPosition: frame, getFillColor: frame, getRadius: frame },
    };
    return [
      new ScatterplotLayer<Vehicle>({
        ...common,
        id: 'glow',
        getRadius: (v: Vehicle) => radiusFor(v.mode) * GLOW_SCALE,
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
        getRadius: (v: Vehicle) => radiusFor(v.mode),
        getFillColor: colorWith(CORE_ALPHA),
      }),
    ];
  }
}
