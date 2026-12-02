import { MapboxOverlay } from '@deck.gl/mapbox';
import { IconLayer, ScatterplotLayer, TextLayer } from '@deck.gl/layers';
import type { Map as MapLibreMap } from 'maplibre-gl';
import type { Mode, Vehicle } from './live';
import { MODE_RANK, type Candidate } from './pick';
import { parseHex, radiusFor } from './palette';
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

type Target = number[];

/** Draws vehicles on top of the map with deck.gl: glowing dots, then oriented shapes with line numbers. */
export class Vehicles {
  private overlay = new MapboxOverlay({ interleaved: false, layers: [] });
  private buffers = new VehicleBuffers();
  private lvl: Level = 'dots';
  private seen = false;
  private frame = 0;
  private current: Vehicle[] = [];
  private labelled: Vehicle[] = [];
  private atlas = drawAtlas();
  private ink: [number, number, number] = tokenColor('--color-ink', [240, 243, 247]);
  private paper: [number, number, number] = tokenColor('--color-paper', [27, 30, 36]);
  private ringFor: Vehicle | undefined;
  private ringData: Vehicle[] = [];

  constructor(map: MapLibreMap) {
    map.addControl(this.overlay);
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
    const ringRadius = (v: Vehicle) => (this.lvl === 'dots' ? radiusFor(v.mode) : lengthFor(v.mode) / 2) + 3;
    const ring = new ScatterplotLayer<Vehicle>({
      id: 'selected',
      data: this.ringData,
      pickable: false,
      radiusUnits: 'pixels',
      billboard: true,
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

    const b = this.buffers;
    b.fill(vs);
    const labels = this.labelled;
    labels.length = 0;
    for (const v of vs) if (v.mode !== 'bus' || zoom >= BUS_LABEL_ZOOM) if (v.line) labels.push(v);
    this.overlay.setProps({
      layers: [
        new IconLayer({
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
        }),
        new TextLayer<Vehicle>({
          id: 'labels',
          data: labels,
          pickable: false,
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
          updateTriggers: { getPosition: frame, getColor: frame, getBackgroundColor: frame },
        }),
        ring,
      ],
    });
  }

  /** Screen points of the vehicles drawn last, for picking. Returns how many were written to `out`. */
  candidates(map: MapLibreMap, out: Candidate[]): number {
    let n = 0;
    for (const v of this.current) {
      if (v.alpha < 0.05) continue;
      const p = map.project([v.lon, v.lat]);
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
