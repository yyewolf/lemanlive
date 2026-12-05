import { describe, expect, it } from 'vitest';
import type { Box, TracksResponse } from './api';
import { buildParts, drawNetwork, gaugeOf, K_RAIL, K_TRAM, Network, SAMPLE_M, smoothingOf, solveHeights, type NetParts } from './network';
import { SleeperBuffers, METRE_GAUGE, STANDARD_GAUGE, BALLAST_DROP } from './track';

const M_PER_DEG = 111195.08;
const LAT = 46.5;
const COS = Math.cos((LAT * Math.PI) / 180);
/** x metres east and y north of (6.5, 46.5). */
const at = (x: number, y = 0): [number, number] => [6.5 + x / (M_PER_DEG * COS), LAT + y / M_PER_DEG];
const BOX: Box = { minLon: at(-6000)[0], minLat: at(0, -6000)[1], maxLon: at(6000)[0], maxLat: at(0, 6000)[1] };
const eastOf = (lon: number) => (lon - 6.5) * M_PER_DEG * COS;

/** A straight track from -4 km to 4 km east, nodes every `every` metres, all of `kind`, edges in [from, to] in a tunnel. */
function line(every = 400, kind = K_RAIL, tunnel?: [number, number]): TracksResponse {
  const nodes: number[] = [];
  const edges: number[] = [];
  let i = 0;
  for (let x = -4000; x <= 4000; x += every, i++) {
    nodes.push(...at(x));
    if (i > 0) edges.push(i - 1, i, kind, tunnel && x - every >= tunnel[0] && x <= tunnel[1] ? 1 : 0);
  }
  return { nodes, edges };
}
/** The ground under each sample of `p`, from a height by metres east. */
const groundOf = (p: NetParts, h: (x: number) => number) => Float64Array.from(p.lon, (lon) => h(eastOf(lon)));

/** Builds, solves on `h` and indexes, as the worker and the main thread do between them. */
function solved(data: TracksResponse, h: (x: number) => number, box = BOX) {
  const p = buildParts(box, data);
  const g = groundOf(p, h);
  const z = solveHeights(p, g);
  const net = new Network(p);
  net.setHeights(z, g);
  return { p, z, g, net };
}

describe('network', () => {
  it('joins the edges of one track into one chain, sampled every SAMPLE_M at most', () => {
    const p = buildParts(BOX, line());
    expect(p.chainOff.length - 1).toBe(1);
    const n = p.chainOff[1];
    expect(p.chainDist[n - 1]).toBeCloseTo(8000, 0);
    for (let i = 1; i < n; i++) expect(p.chainDist[i] - p.chainDist[i - 1]).toBeLessThanOrEqual(SAMPLE_M + 1e-6);
  });

  it('splits chains at junctions', () => {
    // a Y: 0 -> 1 -> 2 east, and 1 -> 3 north
    const p = buildParts(BOX, { nodes: [...at(0), ...at(500), ...at(1000), ...at(500, 500)], edges: [0, 1, 1, 0, 1, 2, 1, 0, 1, 3, 1, 0] });
    expect(p.chainOff.length - 1).toBe(3);
  });

  it('keeps a steady slope and flattens bumps, the same along the whole track', () => {
    const { net } = solved(line(), (x) => 500 + 0.02 * x + 8 * Math.sin((2 * Math.PI * x) / 120));
    let steepest = 0;
    for (let x = -2000; x < 2000; x += 10) {
      const z = net.zAt(...at(x));
      expect(Math.abs(z - (500 + 0.02 * x))).toBeLessThan(1);
      steepest = Math.max(steepest, Math.abs(net.zAt(...at(x + 10)) - z) / 10);
    }
    expect(steepest).toBeLessThan(0.03);
  });

  it('runs a tunnel smooth from portal to portal, under the hill', () => {
    // a hill 300 m high between -500 and 500 m, the tunnel through it from -600 to 600
    const { net } = solved(line(100, K_RAIL, [-600, 600]), (x) => 400 + Math.max(0, 300 - Math.abs(x) * 0.6));
    expect(net.zAt(...at(0))).toBeLessThan(410);
    expect(net.zAt(...at(-2000))).toBeCloseTo(400, 0);
  });

  it('ignores ground not loaded yet (0)', () => {
    const { net } = solved(line(), (x) => (x > 0 && x < 300 ? 0 : 450));
    expect(net.zAt(...at(150))).toBeCloseTo(450, 0);
  });

  it('starts a new solve from the last heights and lands in the same place', () => {
    const p = buildParts(BOX, line());
    const g = groundOf(p, (x) => 500 + 0.01 * x);
    const z1 = solveHeights(p, g);
    const z2 = solveHeights(p, g, z1);
    // within what the solver stops at (a centimetre of residual per sample, a little more in height)
    for (let i = 0; i < z1.length; i += 50) expect(Math.abs(z2[i] - z1[i])).toBeLessThan(0.15);
  });

  it('answers only on the track, and not before the first heights', () => {
    const p = buildParts(BOX, line());
    const net = new Network(p);
    expect(net.zAt(...at(0))).toBeNaN();
    const g = groundOf(p, () => 450);
    net.setHeights(solveHeights(p, g), g);
    expect(net.zAt(...at(0))).toBeCloseTo(450, 3);
    expect(net.zAt(...at(0, 1))).toBeCloseTo(450, 3);
    // a path a few metres off (simplified, a chord across a curve) still stands on it; a line 10 m away does not
    expect(net.zAt(...at(0, 4))).toBeCloseTo(450, 3);
    expect(net.zAt(...at(0, 10))).toBeNaN();
    // heading its way (either direction) it is the track; across it, a crossing line or a bridge over, it is not
    expect(net.zAt(...at(0, 4), 80)).toBeCloseTo(450, 3);
    expect(net.zAt(...at(0, 4), 270)).toBeCloseTo(450, 3);
    expect(net.zAt(...at(0, 1), 0)).toBeNaN();
    expect(net.version).toBe(1);
    expect(net.covers(6.5, LAT, 1000)).toBe(true);
    expect(net.covers(...at(5500), 1000)).toBe(false);
  });

  it('draws every track, rails a gauge apart, fading out near the edge of the box', () => {
    const { p, z, g } = solved(line(400, K_TRAM), () => 450);
    const { shoulder: sh, ballast: ba, rails: ra } = drawNetwork(p, z, g, 1, 1, 1);
    expect([sh.count, ba.count, ra.count]).toEqual([1, 1, 2]);
    const n = ba.vertices;
    const mid = Math.floor(n / 2);
    expect(ba.positions[mid * 3 + 2]).toBeCloseTo(450 - BALLAST_DROP, 6);
    const apart = (ra.positions[mid * 3 + 1] - ra.positions[(n + mid) * 3 + 1]) * M_PER_DEG;
    expect(Math.abs(apart)).toBeCloseTo(METRE_GAUGE + 0.075, 2);
    expect(ba.colors[mid * 4 + 3]).toBe(255);
    // the line ends 2 km inside the box's edge: solid there too; a box edge 200 m away fades it
    const tight = solved(line(400, K_TRAM), () => 450, { ...BOX, maxLon: at(4200)[0] });
    const tb = drawNetwork(tight.p, tight.z, tight.g, 1, 1, 1).ballast;
    expect(tb.colors[(tb.vertices - 1) * 4 + 3]).toBeLessThan(200);
  });

  it('lays sleepers in the window only, at fixed places along each chain', () => {
    const { net } = solved(line(), () => 450);
    const out = new SleeperBuffers();
    net.sleepers(out, { lon: at(0)[0], lat: LAT, radius: 30 }, 1, 1);
    expect(out.count).toBeGreaterThan(95);
    expect(out.count).toBeLessThan(105);
    const lons = (b: SleeperBuffers) => new Set(Array.from({ length: b.count }, (_, i) => b.positions[i * 3]));
    const before = lons(out);
    net.sleepers(out, { lon: at(0.4)[0], lat: LAT, radius: 30 }, 1, 1);
    const shared = [...lons(out)].filter((x) => before.has(x)).length;
    expect(shared).toBeGreaterThan(out.count - 3); // the window moved, the sleepers did not
  });

  it('kinds: smoothing and gauge', () => {
    expect(smoothingOf(K_RAIL)).toBeGreaterThan(smoothingOf(K_TRAM));
    expect(gaugeOf(K_RAIL)).toBe(STANDARD_GAUGE);
    expect(gaugeOf(K_TRAM)).toBe(METRE_GAUGE);
  });
});
