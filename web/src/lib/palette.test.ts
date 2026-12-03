import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { contrast, legible, lighten, MAP_BG, MAP_BG_OKLCH, MIN_CONTRAST, MODE_COLORS, NETWORK_COLORS, NIGHT, parseHex, vehicleColor } from './palette';
import type { Mode } from './live';

const trip = (o: Partial<Parameters<typeof vehicleColor>[0]> & { mode: Mode }) => ({ line: '', category: '', operator: '', ...o });

describe('vehicleColor', () => {
  it('a) uses the line colour from the feed when there is one', () => {
    expect(vehicleColor(trip({ color: '#123456', mode: 'rail', line: 'S1', operator: 'SBB' }))).toEqual([63, 98, 135]); // #123456 is 1.4 against the basemap: lifted to 3.0 in lightness, same hue
    expect(vehicleColor(trip({ color: 'ff8800', mode: 'bus' }))).toEqual([255, 136, 0]); // bright enough as it is
    expect(vehicleColor(trip({ color: '#ffffff', mode: 'bus' }))).toEqual([255, 255, 255]);
    // an unusable colour is no colour
    expect(vehicleColor(trip({ color: 'teal', mode: 'bus' }))).toEqual(parseHex(MODE_COLORS.bus));
  });

  it('b) the Léman Express lines are violet, SNCF and TER slate, whoever runs them', () => {
    for (const line of ['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'RL1', 'RL2', 'RL3', 'RL4', 'RL5', 'RL6']) {
      expect(vehicleColor(trip({ mode: 'rail', line, category: 'R', operator: 'Schweizerische Bundesbahnen SBB' }))).toEqual([0x8a, 0x63, 0xc8]);
    }
    // the French side's L1..L3 are TER trains of SNCF: still the Léman Express
    expect(vehicleColor(trip({ mode: 'rail', line: 'L1', category: 'TER', operator: 'Société Nationale des Chemins de fer Français' }))).toEqual([0x8a, 0x63, 0xc8]);
    expect(vehicleColor(trip({ mode: 'rail', line: 'C13', category: 'TER', operator: 'Société Nationale des Chemins de fer Français' }))).toEqual([0x67, 0x7b, 0x8d]);
    expect(vehicleColor(trip({ mode: 'rail', line: 'TER', category: 'TER', operator: 'Schweizerische Bundesbahnen SBB' }))).toEqual([0x67, 0x7b, 0x8d]);
    expect(vehicleColor(trip({ mode: 'rail', line: '622E', category: 'TGV', operator: 'SNCF Voyageurs' }))).toEqual([0x67, 0x7b, 0x8d]);
    // another operator's L1 is not the Léman Express; Lémanis is
    expect(vehicleColor(trip({ mode: 'rail', line: 'L1', category: 'R', operator: 'Regionalverkehr Bern' }))).toEqual([0xf5, 0, 0]);
    expect(vehicleColor(trip({ mode: 'rail', line: 'L2', category: 'R', operator: 'Lémanis SA' }))).toEqual([0x8a, 0x63, 0xc8]);
    // not Léman Express: RL7, RL19, and a bus or tram that happens to be called L1
    expect(vehicleColor(trip({ mode: 'rail', line: 'RL7', category: 'R', operator: 'SBB' }))).toEqual([0xf5, 0, 0]);
    expect(vehicleColor(trip({ mode: 'rail', line: 'RL19', category: 'R', operator: 'SBB' }))).toEqual([0xf5, 0, 0]);
    expect(vehicleColor(trip({ mode: 'bus', line: 'L1', operator: 'TPG' }))).toEqual(parseHex(MODE_COLORS.bus));
    expect(vehicleColor(trip({ mode: 'tram', line: 'L1', operator: 'SNCF' }))).toEqual(parseHex(MODE_COLORS.tram));
  });

  it('c) otherwise by mode, whoever the operator is', () => {
    const by = (mode: Mode, operator = 'Transports Publics Genevois') => vehicleColor(trip({ mode, line: '12', category: 'X', operator }));
    expect(vehicleColor(trip({ mode: 'rail', line: 'IC1', category: 'IC', operator: 'SBB' }))).toEqual([0xf5, 0, 0]);
    expect(vehicleColor(trip({ mode: 'rail', line: 'IR95', category: 'IR', operator: 'Schweizerische Bundesbahnen SBB' }))).toEqual([0xf5, 0, 0]);
    expect(vehicleColor(trip({ mode: 'rail', line: 'S10', category: 'S', operator: 'Sihltal-Zürich-Uetliberg-Bahn' }))).toEqual([0xf5, 0, 0]);
    expect(by('tram')).toEqual([0xd2, 0xa4, 0x5d]);
    expect(by('bus')).toEqual([0x80, 0xd8, 0xf0]);
    expect(by('metro')).toEqual([0x96, 0x4b, 0xff]);
    expect(by('boat', 'CGN SA')).toEqual([0x40, 0xd8, 0xa0]);
    expect(by('funicular')).toEqual([0xc8, 0xe8, 0x50]);
    expect(by('cablecar')).toEqual([0xc8, 0xe8, 0x50]);
    // a bus and a tram of the same operator differ (the old body colours made them both TPG orange)
    expect(by('bus')).not.toEqual(by('tram'));
  });
});

describe('palette separation', () => {
  // Machado, Oliveira and Fernandes (2009), severity 1, applied in linear RGB
  const SIM = {
    normal: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
    protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  };
  const lin = (c: number) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116);
  function lab(rgb: number[], sim: number[][], scale: number): number[] {
    const l = rgb.map((c) => lin(c * scale)); // the night light multiplies the colour's channels
    const m = sim.map((row) => Math.min(1, Math.max(0, row[0] * l[0] + row[1] * l[1] + row[2] * l[2])));
    const X = 0.4124564 * m[0] + 0.3575761 * m[1] + 0.1804375 * m[2];
    const Y = 0.2126729 * m[0] + 0.7151522 * m[1] + 0.072175 * m[2];
    const Z = 0.0193339 * m[0] + 0.119192 * m[1] + 0.9503041 * m[2];
    const [fx, fy, fz] = [f(X / 0.95047), f(Y), f(Z / 1.08883)];
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  }
  const all: [string, string][] = [
    ...Object.entries(MODE_COLORS).filter(([m]) => m !== 'cablecar'),
    ...Object.entries(NETWORK_COLORS),
  ];
  const pairs = all.flatMap(([a, ca], i) => all.slice(i + 1).map(([b, cb]) => [a, ca, b, cb] as const));

  // Least CIE76 distance between any two colours, measured: by day normal 36.5 (bus, SNCF), deutan 23.4 (rail, tram), protan 23.2
  // (tram, boat); at x0.6 normal 24.1, deutan 17.2, protan 15.3. The thresholds are the ones the palette has always had.
  // Tritan vision (rare) is not guarded.
  for (const [kind, min] of [['normal', 20], ['deutan', 15], ['protan', 12.5]] as const) {
    for (const [scale, when] of [[1, 'by day'], [NIGHT, 'under the night fill light (x0.6)']] as const) {
      it(`every pair differs by at least ${min} (CIE76) ${when}, ${kind} vision`, () => {
        for (const [a, ca, b, cb] of pairs) {
          const x = lab(parseHex(ca), SIM[kind], scale);
          const y = lab(parseHex(cb), SIM[kind], scale);
          const d = Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
          expect(d, `${a} ${ca} vs ${b} ${cb}`).toBeGreaterThanOrEqual(min);
        }
      });
    }
  }

  describe('metro is not the ink', () => {
  it('is far from the ink colour and from white under every vision type, by day and at the night light', () => {
    const INK: [number, number, number] = [240, 243, 247]; // the token's fallback; the real one is within 3 of it
    for (const kind of ['normal', 'deutan', 'protan'] as const) {
      for (const scale of [1, NIGHT]) {
        const m = lab(parseHex(MODE_COLORS.metro), SIM[kind], scale);
        for (const [name, other] of [['ink', INK], ['white', [255, 255, 255]]] as const) {
          const o = lab([...other], SIM[kind], 1); // the ink is not dimmed: it is label text
          expect(Math.hypot(m[0] - o[0], m[1] - o[1], m[2] - o[2]), `metro vs ${name}, ${kind} at x${scale}`).toBeGreaterThanOrEqual(50);
        }
      }
    }
  });
  });
});

describe('legibility on the basemap', () => {
  it('the background is the app.css token', () => {
    const css = readFileSync(path.resolve(import.meta.dirname, '../app.css'), 'utf8');
    const m = css.match(/--color-map-bg:\s*oklch\(([\d.]+)%\s+([\d.]+)\s+([\d.]+)\)/);
    expect(m, '--color-map-bg is an oklch() in app.css').not.toBeNull();
    expect([Number(m![1]) / 100, Number(m![2]), Number(m![3])]).toEqual([MAP_BG_OKLCH.l, MAP_BG_OKLCH.c, MAP_BG_OKLCH.h]);
    expect(MAP_BG).toEqual([12, 15, 22]);
  });

  it('contrast of known colours', () => {
    expect(contrast([0, 0, 0]).toFixed(2)).toBe('1.10');
    expect(contrast([0x4f, 0x2e, 0x83]).toFixed(2)).toBe('1.87');
    expect(contrast([0x4f, 0x2e, 0x83], MAP_BG, NIGHT).toFixed(2)).toBe('1.28');
    expect(contrast([0x5a, 0x6b, 0x7b]).toFixed(2)).toBe('3.49');
    expect(contrast([0xeb, 0, 0]).toFixed(2)).toBe('4.14');
  });

  it('lifts the lightness of a dark colour to 3.0 and keeps its hue', () => {
    expect(legible([0, 0, 0])).toEqual([95, 95, 95]);
    expect(legible([0x0a, 0x1a, 0x3a])).toEqual([75, 96, 133]);
    expect(legible([0x4f, 0x2e, 0x83])).toEqual([109, 78, 166]); // the old Léman Express violet
    expect(contrast(legible([0, 0, 0]))).toBeGreaterThanOrEqual(MIN_CONTRAST);
    expect(contrast(legible([0x0a, 0x1a, 0x3a]))).toBeGreaterThanOrEqual(MIN_CONTRAST);
    // hue stays blue: blue is still the strongest channel
    const navy = legible([0x0a, 0x1a, 0x3a]);
    expect(navy[2]).toBeGreaterThan(navy[1]);
    expect(navy[1]).toBeGreaterThan(navy[0]);
  });

  it('leaves a colour that is legible as it is (the same array), white included', () => {
    const red: [number, number, number] = [0xf5, 0, 0];
    expect(legible(red)).toBe(red);
    const white: [number, number, number] = [255, 255, 255];
    expect(legible(white)).toBe(white);
  });

  it('every palette colour holds 3.0 by day and 2.0 at the night light', () => {
    for (const [name, hex] of [...Object.entries(MODE_COLORS), ...Object.entries(NETWORK_COLORS)]) {
      const rgb = parseHex(hex);
      expect(contrast(rgb), `${name} ${hex} by day`).toBeGreaterThanOrEqual(MIN_CONTRAST);
      expect(contrast(rgb, MAP_BG, NIGHT), `${name} ${hex} at night`).toBeGreaterThanOrEqual(2);
      expect(legible(rgb)).toBe(rgb);
    }
    expect(contrast(parseHex(NETWORK_COLORS.lemanExpress)).toFixed(2)).toBe('4.29');
    expect(contrast(parseHex(NETWORK_COLORS.lemanExpress), MAP_BG, NIGHT).toFixed(2)).toBe('2.07');
    expect(contrast(parseHex(NETWORK_COLORS.sncf)).toFixed(2)).toBe('4.38');
    expect(contrast(parseHex(NETWORK_COLORS.sncf), MAP_BG, NIGHT).toFixed(2)).toBe('2.11');
  });
});

describe('lighten', () => {
  it('mixes toward white', () => {
    expect(lighten([0, 100, 255], 0.25)).toEqual([64, 139, 255]);
  });
});
