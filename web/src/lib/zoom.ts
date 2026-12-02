export type Level = 'dots' | 'shapes' | 'models';

export const SHAPES_ZOOM = 12;
export const MODELS_ZOOM = 15.5;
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
