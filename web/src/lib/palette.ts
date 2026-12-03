import type { Mode } from './live';

export type Rgb = [number, number, number];

/** The map's background, from `--color-map-bg: oklch(17% 0.015 262)` in app.css (a test parses app.css and checks it is still this). */
export const MAP_BG_OKLCH = { l: 0.17, c: 0.015, h: 262 };

const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const gamma = (x: number) => (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055);

/** OKLCH (L 0..1, C, h degrees) to linear sRGB, unclamped. */
function oklchToLinear(l: number, c: number, h: number): [number, number, number] {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ];
}

/** sRGB 0..255 to OKLCH. */
function toOklch([r, g, b]: Rgb): { l: number; c: number; h: number } {
  const [lr, lg, lb] = [lin(r / 255), lin(g / 255), lin(b / 255)];
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { l: L, c: Math.hypot(a, bb), h: ((Math.atan2(bb, a) * 180) / Math.PI + 360) % 360 };
}

/** OKLCH to sRGB 0..255 (rounded), or null when it falls outside the sRGB gamut. */
function oklchToRgb(l: number, c: number, h: number): Rgb | null {
  const v = oklchToLinear(l, c, h);
  if (v.some((x) => x < -0.0005 || x > 1.0005)) return null;
  return v.map((x) => Math.round(255 * gamma(Math.min(1, Math.max(0, x))))) as Rgb;
}

export const MAP_BG: Rgb = oklchToRgb(MAP_BG_OKLCH.l, MAP_BG_OKLCH.c, MAP_BG_OKLCH.h) ?? [12, 15, 22];

/** Relative luminance (WCAG) of sRGB 0..255. */
export function luminance([r, g, b]: Rgb): number {
  return 0.2126 * lin(r / 255) + 0.7152 * lin(g / 255) + 0.0722 * lin(b / 255);
}

/** WCAG contrast ratio of two colours; `scale` dims the first the way the 3D night light does (every channel times it). */
export function contrast(fg: Rgb, bg: Rgb = MAP_BG, scale = 1): number {
  const a = luminance([fg[0] * scale, fg[1] * scale, fg[2] * scale]);
  const b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** Least contrast a vehicle colour may have against the basemap. */
export const MIN_CONTRAST = 3;
/** The floor palette contrast is checked at for 3D bodies: the walls' darkest multiplier is `WALL_FLOOR` (0.66, see sun.ts),
 *  a roof is 1.00 by day and by night. */
export const NIGHT = 0.6;

/**
 * `rgb` itself when it has `min` contrast against `bg`; else the same hue and chroma lifted in lightness (OKLCH, chroma
 * pulled back only as far as the sRGB gamut needs) to the least lightness that reaches `min`. Pure; allocates only when it lifts.
 */
export function legible(rgb: Rgb, bg: Rgb = MAP_BG, min = MIN_CONTRAST): Rgb {
  if (contrast(rgb, bg) >= min) return rgb;
  const { l, c, h } = toOklch(rgb);
  const at = (lightness: number): Rgb => {
    // the most chroma up to the colour's own that this lightness can show
    let lo = 0;
    let hi = c;
    let best = oklchToRgb(lightness, 0, h) as Rgb;
    for (let i = 0; i < 14; i++) {
      const mid = (lo + hi) / 2;
      const got = oklchToRgb(lightness, mid, h);
      if (got) {
        best = got;
        lo = mid;
      } else hi = mid;
    }
    return oklchToRgb(lightness, hi, h) ?? best;
  };
  let lo = l;
  let hi = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (contrast(at(mid), bg) >= min) hi = mid;
    else lo = mid;
  }
  return at(hi);
}

/**
 * The one colour rule, for every level of detail (dots, shapes, 3D bodies). palette.ts is the only place colours are
 * defined; `web/src/app.css` has UI tokens only, no mode tokens, and its `--color-map-bg` is mirrored by `MAP_BG_OKLCH`
 * above (palette.test.ts parses app.css to keep the two in step).
 *
 * Every colour, whatever its source, is made `legible` against that background (contrast 3.0), and the defaults below
 * are chosen to pass without help, also at night (walls of 3D bodies times 0.6 on every channel: 2.0). Chosen for deutan and
 * protan vision too (Machado 2009 simulation, then CIE76): least distance between any two colours, day / night:
 * normal 36.5 / 24.1 (bus, SNCF slate), deutan 23.4 / 17.2 (rail, tram), protan 23.2 / 15.3 (tram, boat). Tritan vision is
 * weaker (bus and boat), not guarded.
 * Tram amber, bus sky blue, metro violet, boat green, funicular lime. Metro is not white: white is the ink of the labels,
 * the selection band and the headlights. It was searched over the whole sRGB cube for the largest least distance to every
 * other colour (and to the ink) under the three vision types, by day and at night, with contrast 3.0 and 2.0 at 0.6; this
 * violet is the best of the hue circle, 28 or more from the Léman Express violet under every vision type at night. SBB red is a
 * touch lighter than SBB's own #eb0000 so it keeps 2.0 at night.
 */
export const MODE_COLORS: Record<Mode, string> = {
  rail: '#f50000', // SBB red: long-distance and regional rail
  tram: '#d2a45d',
  bus: '#80d8f0', // buses and trolleybuses
  metro: '#964bff', // not white: that is the ink
  boat: '#40d8a0',
  funicular: '#c8e850',
  cablecar: '#c8e850',
};

export const NETWORK_COLORS = {
  lemanExpress: '#8a63c8', // the network's violet #4f2e83 is 1.9 against the basemap; this keeps its hue and passes
  sncf: '#677b8d', // slate #5a6b7b lightened until it holds 2.0 at night
};

const LEMAN_EXPRESS_LINE = /^R?L[1-6]$/; // L1..L6 and RL1..RL6, as the feeds name them
// who runs them in the data: SBB (the RL lines, "Schweizerische Bundesbahnen SBB"), SNCF (L1..L3 on the French side,
// "Société Nationale des Chemins de fer Français") and Lémanis, the operating company
const LEMAN_EXPRESS_OPERATOR = /SBB|Schweizerische Bundesbahnen|CFF|FFS|SNCF|Société Nationale des Chemins de fer|Lémanis|Lemanis/i;
const SNCF = /SNCF|Société Nationale des Chemins de fer/i;
const HEX = /^#?[0-9a-f]{6}$/i;

const parsed = new Map<string, Rgb>();
const cached = (hex: string): Rgb => {
  let c = parsed.get(hex);
  if (!c) parsed.set(hex, (c = legible(parseHex(hex))));
  return c;
};

/**
 * The colour of a vehicle, the same at every zoom: a) the line's own colour from the feed, else b) a named network's
 * (Léman Express lines violet, SNCF and TER slate; rail only), else c) the mode's; lifted to be legible on the basemap.
 * Computed once per distinct colour; the result is shared: do not change it.
 */
export function vehicleColor(v: { color?: string; mode: string; line: string; category: string; operator: string }): Rgb {
  if (v.color && HEX.test(v.color)) return cached(v.color);
  if (v.mode === 'rail') {
    if (LEMAN_EXPRESS_LINE.test(v.line) && LEMAN_EXPRESS_OPERATOR.test(v.operator)) return cached(NETWORK_COLORS.lemanExpress);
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
