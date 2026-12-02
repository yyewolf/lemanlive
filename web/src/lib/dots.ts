import { MapboxOverlay } from '@deck.gl/mapbox';
import { ScatterplotLayer } from '@deck.gl/layers';
import type { Map as MapLibreMap } from 'maplibre-gl';
import type { Vehicle } from './live';
import { parseHex, radiusFor } from './palette';

const GLOW_SCALE = 2.5;
const GLOW_ALPHA = 0.18 * 255;
const CORE_ALPHA = 0.95 * 255;

const rgbCache = new Map<string, [number, number, number]>();
function rgb(hex: string): [number, number, number] {
  let c = rgbCache.get(hex);
  if (!c) rgbCache.set(hex, (c = parseHex(hex)));
  return c;
}

type Target = number[];

const INK_FALLBACK: [number, number, number] = [240, 243, 247]; // the --color-ink token, oklch(95% 0.006 255)

/** The ring colour is the --color-ink token, resolved once to RGB through a canvas. */
function inkColor(): [number, number, number] {
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const ink = getComputedStyle(document.documentElement).getPropertyValue('--color-ink').trim();
  if (!ctx || !ink) return INK_FALLBACK;
  const sentinel = '#010203';
  ctx.fillStyle = sentinel;
  ctx.fillStyle = ink; // an unparsable value is ignored and leaves the sentinel
  if (ctx.fillStyle === sentinel) return INK_FALLBACK;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}

/** Draws vehicles as glowing dots on top of the map with deck.gl. */
export class Dots {
  private overlay = new MapboxOverlay({ interleaved: false, layers: [] });
  private frame = 0;
  private ringColor: [number, number, number, number] = [...inkColor(), 255];
  private ringFor: Vehicle | undefined;
  private ringData: Vehicle[] = [];

  constructor(map: MapLibreMap) {
    map.addControl(this.overlay);
  }

  update(vehicles: Vehicle[], selectedId: string | null = null): void {
    const frame = ++this.frame;
    const position = (v: Vehicle, { target }: { target: Target }) => {
      target[0] = v.lon;
      target[1] = v.lat;
      target[2] = 0;
      return target as unknown as Float64Array;
    };
    const colorWith = (alpha: number) => (v: Vehicle, { target }: { target: Target }) => {
      const c = rgb(v.color);
      target[0] = c[0];
      target[1] = c[1];
      target[2] = c[2];
      target[3] = alpha * v.alpha;
      return target as unknown as Uint8ClampedArray; // deck types colours as typed arrays; plain arrays work
    };
    const selected = selectedId === null ? undefined : vehicles.find((v) => v.id === selectedId);
    if (selected !== this.ringFor) {
      this.ringFor = selected;
      this.ringData = selected ? [selected] : []; // Vehicle objects are reused, so the array only changes with the selection
    }
    const common = {
      data: vehicles,
      pickable: false,
      radiusUnits: 'pixels' as const,
      billboard: true, // face the camera: round dots even on a pitched map
      getPosition: position,
      updateTriggers: { getPosition: frame, getFillColor: frame, getRadius: frame, getLineColor: frame },
    };
    this.overlay.setProps({
      layers: [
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
        new ScatterplotLayer<Vehicle>({
          ...common,
          id: 'selected',
          data: this.ringData,
          filled: false,
          stroked: true,
          lineWidthUnits: 'pixels',
          getLineWidth: 2,
          getRadius: (v: Vehicle) => radiusFor(v.mode) + 3,
          getLineColor: this.ringColor,
        }),
      ],
    });
  }

  destroy(map: MapLibreMap): void {
    map.removeControl(this.overlay);
  }
}
