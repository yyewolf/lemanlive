import { describe, expect, it } from 'vitest';
import { lighten, MODE_COLORS, NETWORK_COLORS, parseHex, vehicleColor } from './palette';
import type { Mode } from './live';

const trip = (o: Partial<Parameters<typeof vehicleColor>[0]> & { mode: Mode }) => ({ line: '', category: '', operator: '', ...o });

describe('vehicleColor', () => {
  it('a) uses the line colour from the feed when there is one', () => {
    expect(vehicleColor(trip({ color: '#123456', mode: 'rail', line: 'S1', operator: 'SBB' }))).toEqual([0x12, 0x34, 0x56]);
    expect(vehicleColor(trip({ color: 'ff8800', mode: 'bus' }))).toEqual([255, 136, 0]);
    // an unusable colour is no colour
    expect(vehicleColor(trip({ color: 'teal', mode: 'bus' }))).toEqual(parseHex(MODE_COLORS.bus));
  });

  it('b) the Léman Express lines are violet, SNCF and TER slate, whoever runs them', () => {
    for (const line of ['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'RL1', 'RL2', 'RL3', 'RL4', 'RL5', 'RL6']) {
      expect(vehicleColor(trip({ mode: 'rail', line, category: 'R', operator: 'Schweizerische Bundesbahnen SBB' }))).toEqual([0x4f, 0x2e, 0x83]);
    }
    // the French side's L1..L3 are TER trains of SNCF: still the Léman Express
    expect(vehicleColor(trip({ mode: 'rail', line: 'L1', category: 'TER', operator: 'Société Nationale des Chemins de fer Français' }))).toEqual([0x4f, 0x2e, 0x83]);
    expect(vehicleColor(trip({ mode: 'rail', line: 'C13', category: 'TER', operator: 'Société Nationale des Chemins de fer Français' }))).toEqual([0x5a, 0x6b, 0x7b]);
    expect(vehicleColor(trip({ mode: 'rail', line: 'TER', category: 'TER', operator: 'Schweizerische Bundesbahnen SBB' }))).toEqual([0x5a, 0x6b, 0x7b]);
    expect(vehicleColor(trip({ mode: 'rail', line: '622E', category: 'TGV', operator: 'SNCF Voyageurs' }))).toEqual([0x5a, 0x6b, 0x7b]);
    // not Léman Express: RL7, RL19, and a bus or tram that happens to be called L1
    expect(vehicleColor(trip({ mode: 'rail', line: 'RL7', category: 'R', operator: 'SBB' }))).toEqual([0xeb, 0, 0]);
    expect(vehicleColor(trip({ mode: 'rail', line: 'RL19', category: 'R', operator: 'SBB' }))).toEqual([0xeb, 0, 0]);
    expect(vehicleColor(trip({ mode: 'bus', line: 'L1', operator: 'TPG' }))).toEqual(parseHex(MODE_COLORS.bus));
    expect(vehicleColor(trip({ mode: 'tram', line: 'L1', operator: 'SNCF' }))).toEqual(parseHex(MODE_COLORS.tram));
  });

  it('c) otherwise by mode, whoever the operator is', () => {
    const by = (mode: Mode, operator = 'Transports Publics Genevois') => vehicleColor(trip({ mode, line: '12', category: 'X', operator }));
    expect(vehicleColor(trip({ mode: 'rail', line: 'IC1', category: 'IC', operator: 'SBB' }))).toEqual([0xeb, 0, 0]);
    expect(vehicleColor(trip({ mode: 'rail', line: 'IR95', category: 'IR', operator: 'Schweizerische Bundesbahnen SBB' }))).toEqual([0xeb, 0, 0]);
    expect(vehicleColor(trip({ mode: 'rail', line: 'S10', category: 'S', operator: 'Sihltal-Zürich-Uetliberg-Bahn' }))).toEqual([0xeb, 0, 0]);
    expect(by('tram')).toEqual([0xe0, 0xa0, 0x40]);
    expect(by('bus')).toEqual([0x80, 0xd8, 0xf0]);
    expect(by('metro')).toEqual([0xf0, 0x70, 0xb8]);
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
    const l = rgb.map((c) => lin(c) * scale);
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

  // Least CIE76 distance between any two colours, measured: by day normal 42.4, deutan 16.0 (tram and funicular),
  // protan 20.5; at x0.6 normal 35.8, deutan 13.5, protan 17.3. The thresholds sit just under the night values.
  // Tritan vision (rare) is not guarded: bus and boat come to 8.8 there.
  for (const [kind, min] of [['normal', 35], ['deutan', 13], ['protan', 17]] as const) {
    for (const [scale, when] of [[1, 'by day'], [0.6, 'under the night fill light (x0.6)']] as const) {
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
});

describe('lighten', () => {
  it('mixes toward white', () => {
    expect(lighten([0, 100, 255], 0.25)).toEqual([64, 139, 255]);
  });
});
