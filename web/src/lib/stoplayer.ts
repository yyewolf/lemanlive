import { ScatterplotLayer, TextLayer } from '@deck.gl/layers';
import type { Map as MapLibreMap } from 'maplibre-gl';
import type { Stop } from './api';
import { Declutter, HOLD_MS } from './declutter';
import { groundBase, groundEpoch, groundFrame, groundZ } from './ground';
import { ScreenProjector } from './screen';
import { boxDistance } from './pick';
import { nameShown, STOP_ZOOM, stopShown, stopTier, type StopTier } from './stops';
import { tokenColor } from './token';
import { ConstantPixelSize, LABEL_FONT } from './vehicles';

// Stops are the quiet layer: small hollow markers and plain names under the vehicles, in the UI's neutral inks (no mode
// colours: those belong to what moves, and no primary ink: that is the selection's). Sizes by tier: rail station, tram-sized stop, bus stop.
const RADIUS: readonly [number, number, number] = [4, 3, 2.25]; // px
const STROKE: readonly [number, number, number] = [1.5, 1.25, 1]; // px
const NAME_SIZE: readonly [number, number, number] = [12, 11, 11]; // px
const NAME_GAP = 4; // px between the marker and its name
const NAME_BOX_H = 15; // px: a line of text and a margin
const RING_GAP = 4; // px from the marker to the selection ring
// A tier's markers come in small and faint at the zoom where they appear (a country of rail stations is a lot of rings)
// and reach their size and ink GROW_ZOOMS levels later.
const GROW_ZOOMS = 3;
const SMALL = 0.5;
const FAINT = 0.45;
const MEASURE_PX = 11;
const CONSTANT_PIXELS = [new ConstantPixelSize()];

type Item = { id: string; stop: Stop; tier: StopTier; x: number; y: number; width: number };
type Target = number[];
type Rgb = [number, number, number];

let measure: CanvasRenderingContext2D | null | undefined;
/** The width in px of a name at `MEASURE_PX`: measured on a canvas, else about 6 px per character. */
function nameWidth(text: string): number {
  if (measure === undefined) {
    measure = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
    if (measure) measure.font = `500 ${MEASURE_PX}px ${LABEL_FONT}`;
  }
  return measure ? measure.measureText(text).width : text.length * 6;
}

/**
 * The stops as deck layers, for the overlay the vehicles are drawn in (under them). Stops do not move, so everything is
 * computed when the stops, the selection or the camera change and for a moment after (names give way to each other
 * with a short hold); in between, `layers` hands back the same layer objects and deck has nothing to do.
 */
export class StopLayers {
  private all: Item[] = [];
  private selected: Item | null = null;
  private shown: Item[] = []; // markers at this zoom
  private byTier: Item[][] = [[], [], []]; // the same without the selected one, per tier
  private named: Item[] = []; // those whose name may be drawn
  private ring: Item[] = [];
  private dirty = true;
  private bands = -1;
  private cam = { lng: NaN, lat: NaN, zoom: NaN, bearing: NaN, pitch: NaN, w: 0, h: 0 };
  private settleUntil = 0;
  private tick = 0;
  private out: unknown[] = [];
  private declutter = new Declutter();
  private projector = new ScreenProjector();
  private ink: Rgb = tokenColor('--color-ink', [240, 243, 247]);
  private ink2: Rgb = tokenColor('--color-ink-2', [196, 200, 207]);
  private muted: Rgb = tokenColor('--color-muted', [160, 165, 173]);
  private paper: Rgb = tokenColor('--color-paper', [27, 30, 36]);
  private bg: Rgb = tokenColor('--color-map-bg', [20, 23, 28]);
  private ground = -1; // the ground epoch the markers were last placed for

  constructor(private map: MapLibreMap) {}

  private item(stop: Stop): Item {
    return { id: stop.id, stop, tier: stopTier(stop.modes), x: 0, y: 0, width: nameWidth(stop.name) };
  }

  /** Replaces the stops (busiest first, as the server sends them). */
  setStops(stops: readonly Stop[]): void {
    this.all = stops.map((s) => this.item(s));
    this.dirty = true;
  }

  /** The selected stop gets a ring and always its name, also when the zoom or the view would not draw it. */
  setSelected(stop: Stop | null): void {
    const was = this.selected?.stop;
    if (stop?.id === was?.id && stop?.lon === was?.lon && stop?.lat === was?.lat) return;
    this.selected = stop ? this.item(stop) : null;
    this.dirty = true;
  }

  /** A stop of the list by id (the selection may be drawn before its detail has loaded). */
  find(id: string): Stop | undefined {
    return this.all.find((i) => i.id === id)?.stop;
  }

  /** The id of the drawn stop nearest to a screen point, within `radius` px of its marker or of its drawn name (0
   *  inside it); null when none is. */
  pick(x: number, y: number, radius: number): string | null {
    let best: string | null = null;
    let bestD = radius;
    for (const it of this.shown) {
      const p = this.map.project([it.stop.lon, it.stop.lat]); // the map's own projection: exact under any padding
      const dist = Math.hypot(p.x - x, p.y - y);
      if (dist <= bestD) {
        bestD = dist;
        best = it.id;
      }
    }
    const d = this.declutter;
    for (let i = 0; i < d.n; i++) {
      if (!d.shown[i]) continue;
      const dist = boxDistance(d.x[i], d.y[i], d.w[i] / 2, d.h[i] / 2, x, y);
      if (dist < bestD || (best === null && dist <= bestD)) {
        bestD = dist;
        best = d.ids[i];
      }
    }
    return best;
  }

  /** The markers drawn last, whether each one's name is, and the box of a drawn name in screen pixels (debug hook). */
  drawn(): { id: string; name: string; lon: number; lat: number; named: boolean; box?: { x0: number; y0: number; x1: number; y1: number } }[] {
    const d = this.declutter;
    const namedAt = new Map(this.named.map((it, i) => [it.id, i]));
    return this.shown.map((it) => {
      const at = namedAt.get(it.id);
      const named = at !== undefined && d.shown[at] === 1;
      const box = named ? { x0: d.x[at] - d.w[at] / 2, y0: d.y[at] - d.h[at] / 2, x1: d.x[at] + d.w[at] / 2, y1: d.y[at] + d.h[at] / 2 } : undefined;
      return { id: it.id, name: it.stop.name, lon: it.stop.lon, lat: it.stop.lat, named, box };
    });
  }

  /** The layers for this frame, bottom first. `now` is `performance.now()`. */
  layers(now: number): unknown[] {
    const map = this.map;
    const c = map.getCenter();
    const canvas = map.getCanvas();
    const cam = this.cam;
    const zoom = map.getZoom();
    const bearing = map.getBearing();
    const pitch = map.getPitch();
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    groundFrame(map);
    const ground = groundEpoch();
    if (ground !== this.ground) {
      // the heights of the ground changed under the markers (elevation tiles arrived, relief was switched)
      this.ground = ground;
      this.dirty = true;
    }
    const moved = c.lng !== cam.lng || c.lat !== cam.lat || zoom !== cam.zoom || bearing !== cam.bearing || pitch !== cam.pitch || w !== cam.w || h !== cam.h;
    if (!moved && !this.dirty && now > this.settleUntil) return this.out;
    if (moved || this.dirty) this.settleUntil = now + HOLD_MS + 100; // names held under a bigger one go after HOLD_MS
    cam.lng = c.lng;
    cam.lat = c.lat;
    cam.zoom = zoom;
    cam.bearing = bearing;
    cam.pitch = pitch;
    cam.w = w;
    cam.h = h;

    // which tiers have markers and names at this zoom: the lists change only when that does
    let bands = 0;
    for (const t of [0, 1, 2] as const) bands |= (stopShown(t, zoom) ? 1 : 0) << t | (nameShown(t, zoom) ? 8 : 0) << t;
    if (this.dirty || bands !== this.bands) {
      this.dirty = false;
      this.bands = bands;
      const sel = this.selected;
      this.shown = this.all.filter((i) => i.id !== sel?.id && stopShown(i.tier, zoom));
      this.byTier = [0, 1, 2].map((t) => this.shown.filter((i) => i.tier === t));
      this.named = this.shown.filter((i) => nameShown(i.tier, zoom));
      if (sel) {
        this.shown.push(sel);
        this.named.push(sel);
      }
      this.ring = sel ? [sel] : [];
    }

    this.projector.setView(c.lng, c.lat, zoom, bearing, pitch, w, h, groundBase());
    const named = this.named;
    const d = this.declutter;
    d.reserve(named.length);
    d.n = named.length;
    for (let i = 0; i < named.length; i++) {
      const it = named[i];
      const boxW = (it.width * NAME_SIZE[it.tier]) / MEASURE_PX;
      d.ids[i] = it.id;
      d.w[i] = boxW;
      d.h[i] = NAME_BOX_H;
      d.rank[i] = it === this.selected ? -1 : it.tier;
      if (this.projector.project(it.stop.lon, it.stop.lat, groundZ(it.stop.lon, it.stop.lat))) {
        d.x[i] = this.projector.x + this.offsetOf(it)[0] + boxW / 2; // the name starts to the right of its marker
        d.y[i] = this.projector.y;
        d.dist[i] = Math.hypot(this.projector.x - w / 2, this.projector.y - h / 2);
      } else {
        d.x[i] = -1e6; // behind the camera
        d.y[i] = -1e6;
        d.dist[i] = 1e6;
      }
    }
    d.ids.length = named.length;
    d.run(now, w, h);

    const tick = ++this.tick;
    const common = {
      pickable: false,
      radiusUnits: 'pixels' as const,
      lineWidthUnits: 'pixels' as const,
      billboard: true, // round on a pitched map
      extensions: CONSTANT_PIXELS, // and the same size near and far
      parameters: { depthCompare: 'always' as const },
      getPosition: this.positionOf,
    };
    this.out = [
      // One layer per tier: its size and strength at this zoom are two uniforms, so zooming rewrites no attribute.
      ...([0, 1, 2] as const).map((t) => {
        const g = Math.min(1, Math.max(0, (zoom - STOP_ZOOM[t]) / GROW_ZOOMS));
        return new ScatterplotLayer<Item>({
          ...common,
          id: `stops-${t}`,
          data: this.byTier[t],
          stroked: true,
          getRadius: RADIUS[t],
          getLineWidth: STROKE[t],
          radiusScale: SMALL + (1 - SMALL) * g,
          opacity: FAINT + (1 - FAINT) * g,
          getFillColor: [...this.paper, 235],
          // secondary inks: the primary one is kept for the vehicles' labels and the selection
          getLineColor: t === 0 ? [...this.ink2, 255] : [...this.muted, 255],
        });
      }),
      new ScatterplotLayer<Item>({
        ...common,
        id: 'stop-selected-marker',
        data: this.ring,
        stroked: true,
        getRadius: (i) => RADIUS[i.tier],
        getLineWidth: (i) => STROKE[i.tier],
        getFillColor: [...this.paper, 255],
        getLineColor: [...this.ink, 255],
      }),
      new ScatterplotLayer<Item>({
        ...common,
        id: 'stop-selected',
        data: this.ring,
        filled: false,
        stroked: true,
        getRadius: (i) => RADIUS[i.tier] + RING_GAP,
        getLineWidth: 2,
        getLineColor: [...this.ink, 255],
      }),
      new TextLayer<Item>({
        id: 'stop-names',
        data: named,
        pickable: false,
        parameters: { depthCompare: 'always' as const },
        getPosition: this.positionOf,
        getText: (i) => i.stop.name,
        getSize: (i) => NAME_SIZE[i.tier],
        sizeUnits: 'pixels',
        fontFamily: LABEL_FONT,
        fontWeight: 500,
        characterSet: 'auto',
        // a halo in the map's ground colour instead of a plate: plates are for the vehicles' line numbers
        fontSettings: { sdf: true, fontSize: 32, buffer: 6, radius: 8 },
        outlineWidth: 2,
        outlineColor: [...this.bg, 255],
        extensions: CONSTANT_PIXELS,
        getColor: (i: Item, { target, index }: { target: Target; index: number }) => {
          const c = i === this.selected ? this.ink : i.tier === 0 ? this.ink2 : this.muted;
          target[0] = c[0];
          target[1] = c[1];
          target[2] = c[2];
          target[3] = d.shown[index] ? 255 : 0; // names with no room are drawn clear
          return target as unknown as Uint8ClampedArray;
        },
        getPixelOffset: (i) => this.offsetOf(i),
        getTextAnchor: 'start',
        getAlignmentBaseline: 'center',
        updateTriggers: { getColor: tick },
      }),
    ];
    return this.out;
  }

  private offsets: [number, number][] = RADIUS.map((r) => [r + NAME_GAP, 0]);
  private selectedOffset: [number, number] = [0, 0];
  private offsetOf(i: Item): [number, number] {
    if (i !== this.selected) return this.offsets[i.tier];
    this.selectedOffset[0] = RADIUS[i.tier] + RING_GAP + NAME_GAP; // clear of the ring
    return this.selectedOffset;
  }

  private positionOf = (i: Item, { target }: { target: Target }) => {
    target[0] = i.stop.lon;
    target[1] = i.stop.lat;
    target[2] = groundZ(i.stop.lon, i.stop.lat);
    return target as unknown as Float64Array;
  };
}
