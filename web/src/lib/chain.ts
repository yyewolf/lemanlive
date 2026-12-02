import type { Mode } from './live';

export type Dims = { cars: number; carLength: number; gap: number }; // metres

const LONG_DISTANCE = new Set(['IC', 'IR', 'EC', 'ICE', 'TGV', 'RJX', 'NJ', 'ICN']);

export function dimsFor(mode: Mode, category: string): Dims {
  const d = (cars: number, carLength: number): Dims => ({ cars, carLength, gap: 1 });
  switch (mode) {
    case 'rail':
      if (LONG_DISTANCE.has(category)) return d(8, 26.5);
      return category === 'RE' ? d(6, 25) : d(4, 18.5);
    case 'tram':
      return d(3, 14);
    case 'metro':
      return d(2, 15);
    case 'boat':
      return d(1, 48);
    default:
      return d(1, 12); // bus, funicular, cable car
  }
}

export function trainLength(d: Dims): number {
  return d.cars * d.carLength + (d.cars - 1) * d.gap;
}

/** Midpoint distance of the vehicle: d clamped to [lo + L/2, hi - L/2]; if hi-lo < L, (lo+hi)/2. */
export function drawDistance(d: number, lo: number, hi: number, length: number): number {
  if (hi - lo < length) return (lo + hi) / 2;
  return Math.min(Math.max(d, lo + length / 2), hi - length / 2);
}

/** [lo, hi] of the leg containing d; at a cusp the incoming leg until `leaving`. */
export function legAt(cusps: Float64Array, length: number, d: number, leaving: boolean): [number, number] {
  let lo = 0;
  for (let i = 0; i < cusps.length; i++) {
    const c = cusps[i];
    if (d < c || (d === c && !leaving)) return [lo, c];
    lo = c;
  }
  return [lo, length];
}

/** Car centre distances, front first, for a midpoint; cars shrink evenly if the leg is shorter than the train. */
export function carDistances(mid: number, lo: number, hi: number, d: Dims, out: Float64Array): number {
  const full = trainLength(d);
  const avail = hi - lo;
  const k = avail < full ? avail / full : 1;
  const carLength = d.carLength * k;
  const gap = d.gap * k;
  const front = mid + (full * k) / 2 - carLength / 2;
  for (let i = 0; i < d.cars; i++) out[i] = front - i * (carLength + gap);
  return d.cars;
}
