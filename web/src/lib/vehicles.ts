import { MapboxOverlay } from '@deck.gl/mapbox';
import { IconLayer, ScatterplotLayer, TextLayer } from '@deck.gl/layers';
import { SimpleMeshLayer } from '@deck.gl/mesh-layers';
import type { Map as MapLibreMap } from 'maplibre-gl';
import type { Mode, Vehicle } from './live';
import { MODE_RANK, type Candidate } from './pick';
import type { Pose } from './path';
import { carDistances, trainLength } from './chain';
import { bodyBoost, bodyMesh, glassMesh, kindFor, KINDS, yawFor, type Kind, type Mesh } from './meshes';
import { lighten, parseHex, radiusFor } from './palette';
import { levelFor, type Level } from './zoom';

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
const MATERIAL = { ambient: 0.55, diffuse: 0.6, shininess: 24, specularColor: [40, 40, 40] as [number, number, number] };

/** Per-car attributes of one kind of vehicle: each car sits on its own point of the path and lies along its chord. */
export class CarBuffers {
  count = 0;
  owner = new Uint32Array(0); // index of the car's vehicle in the list passed to fill
  positions = new Float64Array(0);
  orientations = new Float32Array(0); // pitch, yaw, roll in degrees
  lengths = new Float32Array(0); // metres, shrunk with the train when a leg is short
  colors = new Uint8Array(0);
  private dist = new Float64Array(16);
  private front: Pose = { lon: 0, lat: 0, bearing: 0 };
  private rear: Pose = { lon: 0, lat: 0, bearing: 0 };

  /** Writes the cars of the vehicles of `kind`; `selected` lightens that vehicle's body. */
  fill(vs: Vehicle[], kind: Kind, selected: string | null = null): void {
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
      for (let i = 0; i < cars; i++, n++) {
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
        this.colors[n * 4 + 3] = Math.round(v.alpha * 255);
      }
    }
    this.count = n;
  }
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
    let same = this.ids.length === next.length;
    for (let i = 0; same && i < next.length; i++) same = this.ids[i] === next[i].id && this.lines[i] === next[i].line;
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

/** Pickable vehicles as screen points, written into `out` (objects reused). Faded-out vehicles are skipped. Returns the count. */
export function fillCandidates(
  vs: Pick<Vehicle, 'id' | 'lon' | 'lat' | 'mode' | 'alpha'>[],
  project: (lon: number, lat: number) => { x: number; y: number },
  out: Candidate[],
): number {
  let n = 0;
  for (const v of vs) {
    if (v.alpha < 0.05) continue;
    const p = project(v.lon, v.lat);
    const c = out[n];
    if (c) {
      c.id = v.id;
      c.x = p.x;
      c.y = p.y;
      c.rank = MODE_RANK[v.mode];
    } else {
      out[n] = { id: v.id, x: p.x, y: p.y, rank: MODE_RANK[v.mode] };
    }
    n++;
  }
  return n;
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
  private cars = new Map<Kind, CarBuffers>(KINDS.map((k) => [k, new CarBuffers()]));
  private meshes = new Map<Kind, { body: Mesh; glass: Mesh }>();

  constructor(map: MapLibreMap) {
    map.addControl(this.overlay);
  }

  /** The label strings last given to the text layer (debug hook). */
  labelText(): string[] {
    return this.labels.data.map((v) => v.line);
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
    const inkRing: [number, number, number, number] = [...this.ink, 255];
    const models = this.lvl === 'models';
    const ringRadius = (v: Vehicle) =>
      models ? trainLength(v.dims) / 2 + 4 : (this.lvl === 'dots' ? radiusFor(v.mode) : lengthFor(v.mode) / 2) + 3;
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
      getRadius: ringRadius,
      getLineColor: inkRing,
      updateTriggers: { getPosition: frame, getRadius: frame },
    });

    if (this.lvl === 'dots') {
      this.overlay.setProps({ layers: [...this.dotLayers(vs, frame), ring] });
      return;
    }

    this.labels.update(vs, zoom);
    this.overlay.setProps({
      layers: [
        ...(this.lvl === 'models' ? this.meshLayers(vs, frame, selected, zoom) : [this.shapeLayer(vs, frame)]),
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
      ],
    });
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

  /** Per kind, a body layer and a window layer sharing one set of car buffers. */
  private meshLayers(vs: Vehicle[], frame: number, selected: string | null, zoom: number) {
    const layers: SimpleMeshLayer[] = [];
    const orientation = [0, 0, 0];
    const scale = [1, 1, 1];
    for (const kind of KINDS) {
      const cars = this.cars.get(kind)!;
      cars.fill(vs, kind, selected);
      if (cars.count === 0) continue;
      const boost = bodyBoost(kind, zoom);
      let meshes = this.meshes.get(kind);
      if (!meshes) this.meshes.set(kind, (meshes = { body: bodyMesh(kind, NOMINAL[kind]), glass: glassMesh(kind, NOMINAL[kind]) }));
      const position = { value: cars.positions, size: 3 };
      const common = {
        data: {
          length: cars.count,
          attributes: { getPosition: position, getColor: { value: cars.colors, size: 4, normalized: true } },
        } as never,
        pickable: false,
        material: MATERIAL,
        getOrientation: (_: unknown, { index }: { index: number }) => {
          orientation[0] = cars.orientations[index * 3];
          orientation[1] = cars.orientations[index * 3 + 1];
          orientation[2] = cars.orientations[index * 3 + 2];
          return orientation as [number, number, number];
        },
        getScale: (_: unknown, { index }: { index: number }) => {
          scale[0] = scale[2] = boost;
          scale[1] = cars.lengths[index];
          return scale as [number, number, number];
        },
        updateTriggers: { getPosition: frame, getColor: frame, getOrientation: frame, getScale: frame },
      };
      const asMesh = (m: Mesh) => ({
        attributes: { positions: { value: m.positions, size: 3 }, normals: { value: m.normals, size: 3 } },
        indices: { value: m.indices, size: 1 },
      });
      layers.push(
        new SimpleMeshLayer({ ...common, id: `body-${kind}`, mesh: asMesh(meshes.body) }),
        new SimpleMeshLayer({
          ...common,
          id: `glass-${kind}`,
          mesh: asMesh(meshes.glass),
          getColor: GLASS,
          data: { length: cars.count, attributes: { getPosition: position } } as never,
        }),
      );
    }
    return layers;
  }

  /** Screen points of the vehicles drawn last, for picking. Returns how many were written to `out`. */
  candidates(map: MapLibreMap, out: Candidate[]): number {
    return fillCandidates(this.current, (lon, lat) => map.project([lon, lat]), out);
  }

  destroy(map: MapLibreMap): void {
    map.removeControl(this.overlay);
  }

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
