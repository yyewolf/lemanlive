import type { Mode } from './live';

const LONG_DISTANCE = new Set(['IC', 'IR', 'EC', 'ICE', 'TGV', 'RJX', 'NJ']);

const BY_MODE: Record<Mode, string> = {
  rail: '#ff8c42',
  tram: '#f7b32b',
  metro: '#c77dff',
  bus: '#4cc9f0',
  boat: '#4895ef',
  funicular: '#80ed99',
  cablecar: '#80ed99',
};

/** The trip's own colour when set, else by mode (long-distance rail stands out). */
export function colorFor(trip: { color?: string; mode: string; category: string }): string {
  if (trip.color) return trip.color;
  if (trip.mode === 'rail' && LONG_DISTANCE.has(trip.category)) return '#f25c54';
  return BY_MODE[trip.mode as Mode] ?? BY_MODE.bus;
}

const RADIUS: Record<Mode, number> = {
  rail: 7,
  tram: 5,
  metro: 5,
  boat: 6,
  funicular: 4,
  cablecar: 4,
  bus: 3.5,
};

export function radiusFor(mode: Mode): number {
  return RADIUS[mode] ?? RADIUS.bus;
}

/** Parses #rrggbb (or #rgb) into [r, g, b]; unparsable input gives white. */
export function parseHex(hex: string): [number, number, number] {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  const n = parseInt(h, 16);
  if (h.length !== 6 || Number.isNaN(n)) return [255, 255, 255];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const OPERATOR_COLORS: [RegExp, string][] = [
  [/SBB|CFF|FFS/, '#eb0000'],
  [/TPG|Transports publics genevois/i, '#f39200'],
  [/Léman Express|LEX/i, '#4f2e83'], // livery match not verified
  [/SNCF|TER/, '#5a6b7b'],
];

/** The colour of a vehicle's body: the line colour, else the operator's usual livery, else the mode colour. */
export function bodyColor(trip: { color?: string; mode: string; category: string; operator: string }): string {
  if (trip.color) return trip.color;
  for (const [re, hex] of OPERATOR_COLORS) if (re.test(trip.operator)) return hex;
  return colorFor(trip);
}

/** Mixes a colour toward white by `amount` (0..1) in sRGB. */
export function lighten([r, g, b]: [number, number, number], amount: number): [number, number, number] {
  const mix = (c: number) => Math.round(c + (255 - c) * amount);
  return [mix(r), mix(g), mix(b)];
}
