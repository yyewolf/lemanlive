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

/** Draws vehicles as glowing dots on top of the map with deck.gl. */
export class Dots {
  private overlay = new MapboxOverlay({ interleaved: false, layers: [] });
  private frame = 0;

  constructor(map: MapLibreMap) {
    map.addControl(this.overlay);
  }

  update(vehicles: Vehicle[]): void {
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
    const common = {
      data: vehicles,
      pickable: false,
      radiusUnits: 'pixels' as const,
      billboard: true, // face the camera: round dots even on a pitched map
      getPosition: position,
      updateTriggers: { getPosition: frame, getFillColor: frame, getRadius: frame },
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
      ],
    });
  }

  destroy(map: MapLibreMap): void {
    map.removeControl(this.overlay);
  }
}
