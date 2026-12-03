export type Level = 'dots' | 'shapes' | 'models';

export const SHAPES_ZOOM = 12;
export const MODELS_ZOOM = 16;
export const ZOOM_HYSTERESIS = 0.15;

const LEVELS: Level[] = ['dots', 'shapes', 'models'];
const FROM_ZOOM = [-Infinity, SHAPES_ZOOM, MODELS_ZOOM];

/** The level of detail for a zoom. Once a level is reached, the zoom must pass its threshold by the hysteresis to leave it. */
export function levelFor(zoom: number, prev: Level | null): Level {
  if (prev === null) {
    return zoom >= MODELS_ZOOM ? 'models' : zoom >= SHAPES_ZOOM ? 'shapes' : 'dots';
  }
  let i = LEVELS.indexOf(prev);
  while (i < LEVELS.length - 1 && zoom >= FROM_ZOOM[i + 1] + ZOOM_HYSTERESIS) i++;
  while (i > 0 && zoom < FROM_ZOOM[i] - ZOOM_HYSTERESIS) i--;
  return LEVELS[i];
}

const ramp = (zoom: number, from: number, to: number) => Math.min(1, Math.max(0, (zoom - from) / (to - from)));

/**
 * How large a dot and its glow are drawn at a zoom, as factors of the dot's radius. Far out there are hundreds of
 * vehicles in a city a few pixels wide: full-size dots with full glows pile into one blob, so both shrink.
 */
export function dotScale(zoom: number): { core: number; glow: number } {
  return { core: 0.35 + 0.25 * ramp(zoom, 5, 8) + 0.4 * ramp(zoom, 8, 11), glow: 1 + 1 * ramp(zoom, 9, SHAPES_ZOOM) };
}
