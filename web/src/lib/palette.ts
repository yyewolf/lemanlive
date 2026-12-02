import type { Mode } from './live';

export type Rgb = [number, number, number];

/**
 * The one colour rule, for every level of detail (dots, shapes, 3D bodies). palette.ts is the only place colours are
 * defined: `web/src/app.css` has UI tokens only, no mode tokens, so there is nothing to keep in step.
 *
 * Chosen on the dark basemap by day and at night (3D bodies are multiplied by 0.6 to 0.85 then), and for deutan and
 * protan vision (Machado 2009 simulation, then CIEDE2000): the least distance between any two colours, including the
 * two networks, is 17.3 normal, 10.3 deutan (tram against funicular) and 13.2 protan at night (x0.6); by day 19.0, 10.3
 * and 15.3. Tritan vision is weaker (bus and boat, 5.3) and not guarded. palette.test.ts holds the CIE76 thresholds. Tram amber, bus sky blue, metro pink, boat green, funicular lime.
 */
export const MODE_COLORS: Record<Mode, string> = {
  rail: '#eb0000', // SBB red: long-distance and regional rail
  tram: '#e0a040',
  bus: '#80d8f0', // buses and trolleybuses
  metro: '#f070b8',
  boat: '#40d8a0',
  funicular: '#c8e850',
  cablecar: '#c8e850',
};

export const NETWORK_COLORS = {
  lemanExpress: '#4f2e83',
  sncf: '#5a6b7b',
};

const LEMAN_EXPRESS_LINE = /^R?L[1-6]$/; // L1..L6 and RL1..RL6, as the feeds name them
const SNCF = /SNCF|Société Nationale des Chemins de fer/i;
const HEX = /^#?[0-9a-f]{6}$/i;

const parsed = new Map<string, Rgb>();
const cached = (hex: string): Rgb => {
  let c = parsed.get(hex);
  if (!c) parsed.set(hex, (c = parseHex(hex)));
  return c;
};

/**
 * The colour of a vehicle, the same at every zoom: a) the line's own colour from the feed, else b) a named network's
 * (Léman Express lines violet, SNCF and TER slate; rail only), else c) the mode's. The result is shared: do not change it.
 */
export function vehicleColor(v: { color?: string; mode: string; line: string; category: string; operator: string }): Rgb {
  if (v.color && HEX.test(v.color)) return cached(v.color);
  if (v.mode === 'rail') {
    if (LEMAN_EXPRESS_LINE.test(v.line)) return cached(NETWORK_COLORS.lemanExpress);
    if (v.category === 'TER' || SNCF.test(v.operator)) return cached(NETWORK_COLORS.sncf);
  }
  return cached(MODE_COLORS[v.mode as Mode] ?? MODE_COLORS.bus);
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
export function parseHex(hex: string): Rgb {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  const n = parseInt(h, 16);
  if (h.length !== 6 || Number.isNaN(n)) return [255, 255, 255];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Mixes a colour toward white by `amount` (0..1) in sRGB. */
export function lighten([r, g, b]: [number, number, number], amount: number): [number, number, number] {
  const mix = (c: number) => Math.round(c + (255 - c) * amount);
  return [mix(r), mix(g), mix(b)];
}
