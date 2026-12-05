import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Box, StreamHandlers, TripDTO, TripsResponse } from './api';
import { Labels } from './vehicles';
import { ageText, Live, statusWord, type Transport } from './live';
import { distanceAt, effective, lagged, motion, profileOf } from './position';
import { decodePolyline } from './polyline';
import { makePath, type PathGeom } from './path';
import { dimsFor, trainLength } from './chain';

// (lat 46.2, lon 6.1) -> (lat 46.2, lon 6.2), about 7.7 km, polyline precision 5.
const PATH = '_m~xG_lfd@?_pR';
const T0 = 1_000_000;
const view: Box = { minLon: 6.0, minLat: 46.1, maxLon: 6.4, maxLat: 46.3 };

function trip(over: Partial<TripDTO> = {}): TripDTO {
  return {
    id: 'ch:20261202:a',
    line: 'S1',
    category: 'S',
    mode: 'rail',
    operator: 'op',
    headsign: 'x',
    path: PATH,
    t0: T0,
    // three stops 0 m, 3500 m, 7000 m; no dwell
    stops: [
      [0, 0, 0],
      [200, 200, 3500],
      [400, 400, 7000],
    ],
    ...over,
  } as TripDTO;
}

class FakeTransport implements Transport {
  now = T0 + 100;
  trips: TripDTO[] = [trip()];
  paths: string[] | undefined;
  fetches: { box: Box; zoom: number }[] = [];
  streams: { box: Box; zoom: number; handlers: StreamHandlers; closed: boolean }[] = [];
  fetchTrips = vi.fn(async (box: Box, zoom: number): Promise<TripsResponse> => {
    this.fetches.push({ box, zoom });
    return { now: this.now, trips: this.trips, paths: this.paths };
  });
  openStream = (box: Box, zoom: number, handlers: StreamHandlers) => {
    const s = { box, zoom, handlers, closed: false };
    this.streams.push(s);
    return () => {
      s.closed = true;
    };
  };
  get handlers(): StreamHandlers {
    return this.streams[this.streams.length - 1].handlers;
  }
}

const pose = (g: PathGeom, dist: number) => g.poseAt(dist, { lon: 0, lat: 0, bearing: 0 });
const geom = () => makePath(decodePolyline(PATH));

/** Where the fixture trip (a train) is drawn `distSec` after its t0, with `delays`. */
const modelDist = (distSec: number, delays?: [number, number][]) => {
  const sched = trip().stops.map(([arr, dep, dist]) => ({ arr, dep, dist }));
  const p = profileOf('rail');
  return distanceAt(motion(lagged(effective(sched, delays)), p), distSec, p.accel).dist;
};
const expected = (distSec: number) => pose(geom(), modelDist(distSec));

let tr: FakeTransport;
let live: Live;
const start = async (zoom = 12) => {
  live.setView(view, zoom); // the first view is applied at once
  await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(T0 * 1000 + 100_000)); // local clock equals server now
  tr = new FakeTransport();
  live = new Live(tr, () => Date.now());
});
afterEach(() => {
  live.destroy();
  vi.useRealTimers();
});

describe('Live and Labels', () => {
  it('a trip re-added by a stream event is the object the labels hold', async () => {
    await start();
    const labels = new Labels();
    const before = live.vehicles(Date.now());
    labels.update(before, 14);
    const first = before[0]; // the array itself is reused by the next call
    expect(labels.data[0]).toBe(first);
    tr.handlers.trip!({ trip: trip() }); // same id: Live builds a new Vehicle
    const after = live.vehicles(Date.now());
    expect(after[0]).not.toBe(first);
    expect(labels.update(after, 14)).toBe(true);
    expect(labels.data[0]).toBe(after[0]);
  });
});

describe('Live with real formations', () => {
  const eight = { cars: Array.from({ length: 8 }, () => ({ length: 25.175, type: 'B', first: 0, second: 80, restaurant: false, closed: false, traction: false })), length: 201.4, source: '' };

  it('draws a trip with its formation, whenever it was learnt, and keeps the vehicle object', async () => {
    await start();
    expect(live.vehicles(Date.now())[0].dims.cars).toBe(4); // the S default
    const before = live.vehicles(Date.now())[0];
    live.useFormations((id) => (id === 'ch:20261202:a' ? eight : undefined));
    live.refreshDims('ch:20261202:a');
    const v = live.vehicles(Date.now())[0];
    expect(v).toBe(before);
    expect(v.dims).toEqual({ cars: 8, carLength: 25.175, gap: 1 });
    // the midpoint is clamped by the real length now
    const L = trainLength(v.dims);
    expect(v.drawDist).toBeGreaterThanOrEqual(L / 2 - 1e-6);
  });

  it('a trip re-added by a refetch or a stream event comes with the formation', async () => {
    live.useFormations(() => eight);
    await start();
    expect(live.vehicles(Date.now())[0].dims.cars).toBe(8);
    tr.handlers.trip!({ trip: trip() });
    expect(live.vehicles(Date.now())[0].dims.cars).toBe(8);
  });

  it('refreshing an unknown trip or one without a formation is harmless', async () => {
    await start();
    live.refreshDims('nope');
    live.refreshDims('ch:20261202:a');
    expect(live.vehicles(Date.now())[0].dims).toEqual(dimsFor('rail', 'S'));
  });
});

describe('Live with a shared path table', () => {
  const OTHER = '_m~xG_lfd@_pR?'; // north from the same start
  const byRef = (id: string, pathRef: number, over: Partial<TripDTO> = {}) => trip({ id, path: undefined, pathRef, ...over });

  it('a pathRef trip is placed exactly like the same trip with an inline path', async () => {
    tr.paths = [OTHER, PATH];
    tr.trips = [trip({ id: 'inline', pathRef: 0 }), byRef('ref', 1)];
    await start();
    for (const sec of [-50, 0, 50, 100, 199, 250, 399, 500]) {
      const vs = live.vehicles(T0 * 1000 + sec * 1000 + 100_000);
      const inline = vs.find((v) => v.id === 'inline');
      const ref = vs.find((v) => v.id === 'ref');
      expect(inline === undefined, `at ${sec}`).toBe(ref === undefined);
      if (!inline || !ref) continue;
      expect(ref.lon).toBe(inline.lon);
      expect(ref.lat).toBe(inline.lat);
      expect(ref.bearing).toBe(inline.bearing);
      expect(ref.drawDist).toBe(inline.drawDist);
    }
  });

  it('trips sharing a path share the geometry object, others do not', async () => {
    tr.paths = [PATH, OTHER];
    tr.trips = [byRef('a', 0), byRef('b', 0, { t0: T0 + 60 }), byRef('c', 1)];
    await start();
    const g = (id: string) => live.vehicles(Date.now()).find((v) => v.id === id)!.geom;
    expect(g('b')).toBe(g('a'));
    expect(g('c')).not.toBe(g('a'));
    expect(g('c').length).toBeGreaterThan(0);
  });

  it('keeps per-trip state apart on a shared geometry: two times, two positions', async () => {
    tr.paths = [PATH];
    tr.trips = [byRef('a', 0), byRef('b', 0, { t0: T0 + 100 })];
    await start();
    const vs = live.vehicles(Date.now()); // trip time 100 s for a, 0 s for b
    const a = vs.find((v) => v.id === 'a')!;
    const b = vs.find((v) => v.id === 'b')!;
    expect(a.geom).toBe(b.geom);
    expect(a.lon).toBeGreaterThan(b.lon);
  });

  it('keeps the geometry of an unchanged path across refetches, and builds a new one for a new path', async () => {
    tr.paths = [PATH, OTHER];
    tr.trips = [byRef('a', 0), byRef('c', 1)];
    await start();
    const g = (id: string) => live.vehicles(Date.now()).find((v) => v.id === id)!.geom;
    const [ga, gc] = [g('a'), g('c')];
    tr.paths = [OTHER, PATH]; // the same paths at other indices
    tr.trips = [byRef('a', 1), byRef('c', 0)];
    live.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(tr.fetches).toHaveLength(2);
    expect(g('a')).toBe(ga);
    expect(g('c')).toBe(gc);
    expect(g('a')).not.toBe(g('c'));
  });

  it('a stream trip event keeps its inline path', async () => {
    await start();
    tr.handlers.trip!({ trip: trip({ id: 'ch:20261202:s', pathRef: 0 }) });
    const v = live.vehicles(Date.now()).find((x) => x.id === 'ch:20261202:s')!;
    expect(v.geom.length).toBeGreaterThan(7000);
  });
});

describe('Live', () => {
  it('reuses its result: the same array and the same Vehicle objects on consecutive frames', async () => {
    tr.trips = [trip(), trip({ id: 'ch:20261202:b' })];
    await start();
    const one = live.vehicles(Date.now());
    const members = [...one];
    vi.advanceTimersByTime(1000);
    const two = live.vehicles(Date.now());
    expect(two).toBe(one);
    expect(two).toHaveLength(2);
    expect(two[0]).toBe(members[0]);
    expect(two[1]).toBe(members[1]);
  });

  it('makes no vehicle for a path of one point or none, and never draws one at 0,0', async () => {
    tr.trips = [trip({ id: 'one', path: '_m~xG_lfd@' }), trip({ id: 'none', path: '' }), trip({ id: 'same', path: '_m~xG_lfd@??' })];
    await start();
    expect(live.vehicles(Date.now())).toEqual([]);
    expect(live.has('one')).toBe(false);
    tr.handlers.trip!({ trip: trip({ id: 'ch:20261202:a' }) });
    tr.handlers.trip!({ trip: trip({ id: 'ch:20261202:a', path: '_m~xG_lfd@' }) }); // re-added with no usable path
    expect(live.vehicles(Date.now())).toEqual([]);
  });

  it('places a fetched trip at the sampler position', async () => {
    await start();
    const vs = live.vehicles(Date.now());
    expect(vs).toHaveLength(1);
    const want = expected(100); // mid first leg
    expect(vs[0].lon).toBeCloseTo(want.lon, 9);
    expect(vs[0].lat).toBeCloseTo(want.lat, 9);
    expect(vs[0].bearing).toBeCloseTo(want.bearing, 6);
    expect(vs[0]).toMatchObject({ id: 'ch:20261202:a', mode: 'rail', line: 'S1', alpha: 1, rgb: [245, 0, 0] });
  });

  it('drawDist is the same for a trip at its terminus whatever the zoom', async () => {
    tr.trips = [trip({ category: 'IC' })];
    tr.now = T0 + 400;
    vi.setSystemTime(new Date((T0 + 400) * 1000));
    for (const zoom of [8, 12]) {
      live = new Live(tr, () => Date.now());
      live.setView(view, zoom);
      await vi.advanceTimersByTimeAsync(0);
      const v = live.vehicles(Date.now())[0];
      const want = 7000 - trainLength(dimsFor('rail', 'IC')) / 2;
      expect(v.drawDist).toBeCloseTo(want, 6);
      expect(v.category).toBe('IC');
      const p = pose(v.geom, v.drawDist);
      expect(v.lon).toBeCloseTo(p.lon, 9);
      expect(v.lat).toBeCloseTo(p.lat, 9);
      expect(v.bearing).toBeCloseTo(p.bearing, 6);
      live.destroy();
    }
  });

  describe('cusp stop', () => {
    // north 2224 m to a stop at the cusp, then straight back south 1112 m
    const enc = (v: number) => {
      let n = Math.round(v * 1e5) << 1;
      if (v < 0) n = ~n;
      let r = '';
      while (n >= 0x20) {
        r += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
        n >>= 5;
      }
      return r + String.fromCharCode(n + 63);
    };
    const pts = [46.2, 46.22, 46.21];
    const PATH2 = enc(pts[0]) + enc(6.1) + pts.slice(1).map((l, i) => enc(l - pts[i]) + enc(0)).join('');
    const g = makePath(decodePolyline(PATH2));
    const cusp = g.folds[0];
    const L = trainLength(dimsFor('rail', 'IC'));

    it('holds the train on the incoming leg until it leaves, then on the outgoing leg', async () => {
      expect(g.folds).toHaveLength(1); // a fold with a stop on it: a reversal
      tr.trips = [
        trip({
          category: 'IC',
          path: PATH2,
          stops: [[0, 0, 0], [200, 300, cusp], [500, 500, g.length]],
        }),
      ];
      await start();
      const frame = (at: number) => {
        vi.setSystemTime(new Date((T0 + at) * 1000));
        return live.vehicles(Date.now())[0];
      };
      let v = frame(250);
      expect(v.legHi).toBeCloseTo(cusp, 6);
      expect(v.drawDist).toBeLessThanOrEqual(cusp - L / 2 + 1e-6);
      // it leaves 30 s after the departure at 300 (the departure lag)
      v = frame(329.9);
      expect(v.legHi).toBeCloseTo(cusp, 6);
      expect(v.drawDist).toBeLessThanOrEqual(cusp - L / 2 + 1e-6);
      v = frame(330);
      expect(v.legLo).toBeCloseTo(cusp, 6);
      expect(v.drawDist).toBeGreaterThanOrEqual(cusp + L / 2 - 1e-6);

      // frame by frame across the dwell and the departure
      let prev = { ...frame(150) };
      let jumps = 0;
      for (let at = 150.1; at <= 400; at += 0.1) {
        const cur = { ...frame(at) };
        expect(cur.drawDist).toBeGreaterThanOrEqual(prev.drawDist - 1e-6);
        const step = cur.drawDist - prev.drawDist;
        // the whole body still moves under 100 m/s; the single hand-over at departure is the only jump
        if (step > 100 * 0.1 + 1e-6) {
          jumps++;
          expect(step).toBeCloseTo(L, 3);
        }
        prev = cur;
      }
      expect(jumps).toBe(1);
    });

    const reversing = async () => {
      tr.trips = [trip({ category: 'IC', path: PATH2, stops: [[0, 0, 0], [200, 300, cusp], [500, 500, g.length]] })];
      await start();
      return (at: number) => {
        vi.setSystemTime(new Date((T0 + at) * 1000));
        return live.vehicles(Date.now())[0];
      };
    };
    /** Midpoints every 0.1 s from `a` to `b`; the largest step either way, and the steps of about L. */
    const sweep = (frame: (at: number) => { drawDist: number }, a: number, b: number, from?: number) => {
      // `from`: the midpoint drawn at `a` before an update that arrived at `a`
      let prev = from ?? frame(a).drawDist;
      if (from !== undefined) a -= 0.1;
      let maxStep = 0;
      let switches = 0;
      for (let at = a + 0.1; at <= b + 1e-9; at += 0.1) {
        const cur = frame(at).drawDist;
        const step = Math.abs(cur - prev);
        if (Math.abs(step - L) < 1) switches++;
        else maxStep = Math.max(maxStep, step);
        prev = cur;
      }
      return { maxStep, switches };
    };

    it('a +60 s delay after leaving the reversal stop does not flip the leg back: no jump either way', async () => {
      const frame = await reversing();
      // departed at 300; 50 m out along the outgoing leg a little later
      let at = 300;
      while (frame(at).drawDist < cusp + L / 2 + 50 && at < 400) at += 0.1;
      const before = { ...frame(at) };
      expect(before.legLo).toBeCloseTo(cusp, 6);
      tr.handlers.delay!({ id: 'ch:20261202:a', delays: [[0, 0], [60, 60], [60, 60]] });
      const { maxStep, switches } = sweep(frame, at, 450, before.drawDist);
      expect(switches).toBe(0);
      // per 0.1 s: travel under 1.2 m plus the blend sliding back the distance it had made (about 160 m) over 4 s,
      // eased (at most 1.5 x offset / 4 s)
      const offset = before.drawDist - cusp;
      expect(maxStep).toBeLessThan(1.2 + 0.1 * 1.5 * (offset / 4) + 0.1);
      expect(frame(450).legLo).toBeCloseTo(cusp, 6); // still the outgoing leg after the new departure (360)
    });

    it('a -60 s update while dwelling at the reversal stop switches the leg once', async () => {
      const frame = await reversing();
      sweep(frame, 220, 250);
      const dwelling = frame(250).drawDist;
      expect(dwelling).toBeCloseTo(cusp - L / 2, 6);
      tr.handlers.delay!({ id: 'ch:20261202:a', delays: [[0, 0], [-60, -60], [-60, -60]] });
      const { switches, maxStep } = sweep(frame, 250, 320, dwelling);
      expect(switches).toBe(1);
      expect(maxStep).toBeLessThan(10);
    });
  });

  describe('delay updates', () => {
    const DELAY: [number, number][] = [[0, 0], [60, 60], [60, 60]];
    const metres = (a: { lon: number; lat: number }, b: { lon: number; lat: number }) =>
      Math.hypot((a.lon - b.lon) * 111_320 * Math.cos((46.2 * Math.PI) / 180), (a.lat - b.lat) * 111_320);

    /** Frames every 16 ms for `ms`: the largest step, whether it ever went back (west), the faintest, the last. */
    const run = (ms: number) => {
      let prev = { ...live.vehicles(Date.now())[0] };
      let maxStep = 0;
      let back = false;
      let minAlpha = 1;
      for (let t = 0; t < ms; t += 16) {
        vi.advanceTimersByTime(16);
        const v = { ...live.vehicles(Date.now())[0] };
        maxStep = Math.max(maxStep, metres(prev, v));
        if (v.lon < prev.lon - 1e-9 && v.alpha === 1 && prev.alpha === 1) back = true;
        minAlpha = Math.min(minAlpha, v.alpha);
        prev = v;
      }
      return { maxStep, back, minAlpha, last: prev };
    };

    it('holds the dot where it is when it turns out to be ahead, never running it back, then follows the new timing', async () => {
      await start();
      const before = { ...live.vehicles(Date.now())[0] };
      tr.handlers.delay!({ id: 'ch:20261202:a', delays: DELAY });
      const held = run(10_000);
      expect(metres(before, held.last)).toBeLessThan(1); // still waiting for its timing
      const after = run(30_000);
      expect(held.back || after.back).toBe(false);
      expect(Math.max(held.maxStep, after.maxStep)).toBeLessThan(12);
      const want = pose(geom(), modelDist(140, DELAY));
      expect(after.last.lon).toBeCloseTo(want.lon, 6);
      expect(after.last.lat).toBeCloseTo(want.lat, 6);
    });

    it('catches up gradually with a dot found behind its new timing, never over 2 x its own speed', async () => {
      await start();
      const before = { ...live.vehicles(Date.now())[0] };
      const EARLY: [number, number][] = [[0, 0], [-60, -60], [-60, -60]];
      // the fastest either timing ever drives, in metres per 16 ms frame
      let top = 0;
      for (let at = 0; at < 400; at += 0.1)
        for (const d of [undefined, EARLY]) top = Math.max(top, modelDist(at + 0.1, d) - modelDist(at, d));
      top *= 0.16;
      tr.handlers.delay!({ id: 'ch:20261202:a', delays: EARLY });
      const early = run(6_000);
      expect(early.back).toBe(false);
      expect(early.maxStep).toBeLessThan(2 * top + 0.01);
      expect(metres(before, early.last)).toBeGreaterThan(10); // on its way
      const target = pose(geom(), modelDist(106, EARLY));
      expect(metres(early.last, target)).toBeGreaterThan(100); // but not there in one dash
      const rest = run(120_000);
      expect(rest.back).toBe(false);
      expect(rest.maxStep).toBeLessThan(2 * top + 0.01);
      expect(rest.last.lon).toBeCloseTo(pose(geom(), modelDist(226, EARLY)).lon, 6);
      expect(rest.last.lat).toBeCloseTo(pose(geom(), modelDist(226, EARLY)).lat, 6);
    });

    it('fades over to the new position when waiting for it would take too long', async () => {
      await start();
      const BIG: [number, number][] = [[0, 0], [600, 600], [600, 600]];
      tr.handlers.delay!({ id: 'ch:20261202:a', delays: BIG });
      const r = run(2_000);
      expect(r.back).toBe(false); // it goes back only while faded out
      expect(r.minAlpha).toBeLessThan(0.1);
      expect(r.last.alpha).toBe(1);
      expect(r.last.lon).toBeCloseTo(pose(geom(), modelDist(102, BIG)).lon, 6);
    });

    it('a refetch bringing a new delay keeps the dot continuous', async () => {
      await start();
      const before = { ...live.vehicles(Date.now())[0] };
      tr.trips = [trip({ delays: DELAY })];
      live.wake(); // refetches: the stream is not open
      await vi.advanceTimersByTimeAsync(0);
      expect(tr.fetches).toHaveLength(2);
      expect(metres(before, live.vehicles(Date.now())[0])).toBeLessThan(1);
      expect(run(5_000).back).toBe(false);
    });

    it('does not move on the first frame after the update, and drops the blend state when done', async () => {
      await start();
      const v0 = { ...live.vehicles(Date.now())[0] };
      tr.handlers.delay!({ id: 'ch:20261202:a', delays: DELAY });
      expect(metres(v0, live.vehicles(Date.now())[0])).toBeLessThan(1);
      vi.advanceTimersByTime(40_000);
      live.vehicles(Date.now());
      expect((live as unknown as { trips: Map<string, { blend?: unknown }> }).trips.get('ch:20261202:a')!.blend).toBeUndefined();
    });

    it('stays continuous when a second update arrives mid-blend', async () => {
      await start();
      live.vehicles(Date.now());
      tr.handlers.delay!({ id: 'ch:20261202:a', delays: DELAY });
      vi.advanceTimersByTime(1_500);
      const mid = { ...live.vehicles(Date.now())[0] };
      tr.handlers.delay!({ id: 'ch:20261202:a', delays: [[0, 0], [-30, -30], [-30, -30]] });
      expect(metres(mid, live.vehicles(Date.now())[0])).toBeLessThan(1);
    });
  });

  it('hands the tunnels and bridges of a trip to its vehicle', async () => {
    tr.trips = [trip({ structs: [[1000, 2000, 1]] })];
    await start();
    expect(live.vehicles(Date.now())[0].structs).toEqual([[1000, 2000, 1]]);
  });

  it('ignores delays for unknown trips', async () => {
    await start();
    tr.handlers.delay!({ id: 'nope', delays: [[1, 1]] });
    expect(live.vehicles(Date.now())).toHaveLength(1);
  });

  it('adds a trip from a trip event', async () => {
    await start();
    tr.handlers.trip!({ trip: trip({ id: 'ch:20261202:b', mode: 'bus', category: 'B' }) });
    const vs = live.vehicles(Date.now());
    expect(vs.map((v) => v.id).sort()).toEqual(['ch:20261202:a', 'ch:20261202:b']);
    expect(vs.find((v) => v.id.endsWith(':b'))!.rgb).toEqual([128, 216, 240]);
  });

  it('removes a cancelled trip and never draws one fetched as cancelled', async () => {
    tr.trips = [trip(), trip({ id: 'ch:20261202:c', cancelled: true })];
    await start();
    expect(live.vehicles(Date.now()).map((v) => v.id)).toEqual(['ch:20261202:a']);
    tr.handlers.cancel!({ id: 'ch:20261202:a' });
    expect(live.vehicles(Date.now())).toHaveLength(0);
  });

  it('drops trips whose effective end is past and hides those not yet started', async () => {
    await start();
    expect(live.vehicles(Date.now() + 500_000)).toHaveLength(0);
    expect(live.vehicles(Date.now())).toHaveLength(0); // dropped for good
  });

  it('asks for a box 15 % wider than the view on each side, for the trips and for the stream', async () => {
    await start();
    const asked = { minLon: 5.94, minLat: 46.07, maxLon: 6.46, maxLat: 46.33 };
    for (const box of [tr.fetches[0].box, tr.streams[0].box]) {
      expect(box.minLon).toBeCloseTo(asked.minLon, 9);
      expect(box.minLat).toBeCloseTo(asked.minLat, 9);
      expect(box.maxLon).toBeCloseTo(asked.maxLon, 9);
      expect(box.maxLat).toBeCloseTo(asked.maxLat, 9);
    }
  });

  it('keeps the asked box inside the valid longitudes and latitudes', async () => {
    live.setView({ minLon: -179, minLat: -89, maxLon: 179, maxLat: 89 }, 2);
    await vi.advanceTimersByTimeAsync(0);
    expect(tr.fetches[0].box).toEqual({ minLon: -180, minLat: -90, maxLon: 180, maxLat: 90 });
  });

  it('refetches only when the view leaves the box the server answered for', async () => {
    await start();
    expect(tr.fetches).toHaveLength(1);
    // the asked box is 0.52 deg wide and the server answers for 20 % more of it on each side: 0.164 deg of
    // longitude around the view. Stay inside
    live.setView({ ...view, minLon: 6.16, maxLon: 6.56 }, 12);
    await vi.advanceTimersByTimeAsync(300);
    expect(tr.fetches).toHaveLength(1);
    // just outside
    live.setView({ ...view, minLon: 6.17, maxLon: 6.57 }, 12);
    await vi.advanceTimersByTimeAsync(299);
    expect(tr.fetches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(tr.fetches).toHaveLength(2);
    expect(tr.fetches[1].box.minLon).toBeCloseTo(6.17 - 0.06, 9); // the request is for the current view
    expect(tr.streams[0].closed).toBe(true);
    expect(tr.streams).toHaveLength(2);
    expect(tr.streams[1].box).toEqual(tr.fetches[1].box);
  });

  it('refetches when the zoom crosses 9 or 11 but not otherwise', async () => {
    await start(11.5);
    live.setView(view, 12.5);
    await vi.advanceTimersByTimeAsync(300);
    expect(tr.fetches).toHaveLength(1);
    live.setView(view, 10.9);
    await vi.advanceTimersByTimeAsync(300);
    expect(tr.fetches).toHaveLength(2);
    live.setView(view, 8.9);
    await vi.advanceTimersByTimeAsync(300);
    expect(tr.fetches).toHaveLength(3);
    live.setView(view, 8);
    await vi.advanceTimersByTimeAsync(300);
    expect(tr.fetches).toHaveLength(3);
  });

  it('applies the first view at once, with no debounce', async () => {
    live.setView(view, 12);
    expect(tr.streams).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(tr.fetches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(300);
    expect(tr.fetches).toHaveLength(1); // and not a second time once the debounce would have run
  });

  it('debounces rapid setView calls after the first', async () => {
    await start();
    const far = { ...view, minLon: 7.3, maxLon: 7.7 };
    live.setView(far, 12);
    await vi.advanceTimersByTimeAsync(200);
    live.setView(far, 12);
    await vi.advanceTimersByTimeAsync(200);
    expect(tr.fetches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(tr.fetches).toHaveLength(2);
  });

  it('refetches when the stream reopens, not on its first open', async () => {
    await start();
    tr.handlers.open!();
    await vi.advanceTimersByTimeAsync(0);
    expect(tr.fetches).toHaveLength(1);
    tr.handlers.open!();
    await vi.advanceTimersByTimeAsync(0);
    expect(tr.fetches).toHaveLength(2);
  });

  describe('a stream the browser gave up on', () => {
    it('reopens after 2 s, 5 s, 15 s, 30 s, then refetches once open', async () => {
      await start();
      tr.handlers.open!();
      for (const wait of [2_000, 5_000, 15_000, 30_000, 30_000]) {
        const n = tr.streams.length;
        tr.handlers.error!(true);
        await vi.advanceTimersByTimeAsync(wait - 1);
        expect(tr.streams).toHaveLength(n);
        await vi.advanceTimersByTimeAsync(1);
        expect(tr.streams).toHaveLength(n + 1);
        expect(tr.streams[n - 1].closed).toBe(true);
        expect(tr.streams[n].box).toEqual(tr.streams[0].box);
      }
      const fetches = tr.fetches.length;
      tr.handlers.open!(); // reopened: now the refetch
      await vi.advanceTimersByTimeAsync(0);
      expect(tr.fetches).toHaveLength(fetches + 1);
      // success resets the backoff
      tr.handlers.error!(true);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(tr.streams).toHaveLength(7);
    });

    it('leaves a stream the browser is retrying itself alone', async () => {
      await start();
      tr.handlers.error!(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(tr.streams).toHaveLength(1);
    });

    it('reopens at once from wake()', async () => {
      await start();
      tr.handlers.error!(true);
      live.wake();
      expect(tr.streams).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(tr.streams).toHaveLength(2); // the pending timer was cancelled
    });

    it('does not reopen after destroy', async () => {
      await start();
      tr.handlers.error!(true);
      live.destroy();
      await vi.advanceTimersByTimeAsync(60_000);
      live.wake();
      expect(tr.streams).toHaveLength(1);
    });

    it('ignores an error from a stream that was already replaced', async () => {
      await start();
      const old = tr.handlers;
      live.setView({ ...view, minLon: 9, maxLon: 9.4 }, 12);
      await vi.advanceTimersByTimeAsync(300);
      expect(tr.streams).toHaveLength(2);
      old.error!(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(tr.streams).toHaveLength(2);
    });
  });

  it('refetches on wake and every 5 minutes', async () => {
    await start();
    live.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(tr.fetches).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(tr.fetches.length).toBeGreaterThanOrEqual(3);
  });

  it('does not refetch on wake when the last trips response is under 30 s old and the stream is open', async () => {
    await start();
    tr.handlers.open!();
    await vi.advanceTimersByTimeAsync(2_000);
    live.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(tr.fetches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(28_000);
    live.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(tr.fetches).toHaveLength(2); // 30 s old: asked again
  });

  it('refetches on wake, however recent the response, when the stream is not open', async () => {
    await start();
    tr.handlers.open!();
    tr.handlers.error!(false); // the browser is reconnecting
    live.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(tr.fetches).toHaveLength(2);
    tr.handlers.open!(); // reconnected: the refetch every reopen makes
    await vi.advanceTimersByTimeAsync(0);
    expect(tr.fetches).toHaveLength(3);
    live.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(tr.fetches).toHaveLength(3);
  });

  it('a new stream is not open until it says so', async () => {
    await start();
    tr.handlers.open!();
    live.setView({ ...view, minLon: 9, maxLon: 9.4 }, 12);
    await vi.advanceTimersByTimeAsync(300);
    expect(tr.fetches).toHaveLength(2);
    live.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(tr.fetches).toHaveLength(3);
  });

  it('wake and the frame gap noticing the same return make one request, and abort none', async () => {
    await start();
    tr.handlers.open!();
    live.vehicles(Date.now());
    await vi.advanceTimersByTimeAsync(40_000); // the page was hidden: no frames
    live.wake(); // visibilitychange
    live.vehicles(Date.now()); // then the first frame, 40 s after the last
    await vi.advanceTimersByTimeAsync(0);
    expect(tr.fetches).toHaveLength(2);
    expect((tr.fetchTrips.mock.calls[1] as unknown as [Box, number, AbortSignal])[2].aborted).toBe(false);
    // the other order
    await vi.advanceTimersByTimeAsync(40_000);
    live.vehicles(Date.now());
    live.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(tr.fetches).toHaveLength(3);
    expect((tr.fetchTrips.mock.calls[2] as unknown as [Box, number, AbortSignal])[2].aborted).toBe(false);
  });

  it('a request that has hung since before the page went away is replaced on wake', async () => {
    await start();
    let abortedOld = false;
    tr.fetchTrips.mockImplementationOnce((_b: Box, _z: number, signal?: AbortSignal) => {
      signal!.addEventListener('abort', () => (abortedOld = true));
      return new Promise<TripsResponse>(() => {});
    });
    live.wake(); // starts the request that hangs
    await vi.advanceTimersByTimeAsync(5_000);
    live.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(abortedOld).toBe(true);
    expect(tr.fetches).toHaveLength(2);
  });

  it('refetches after a gap of more than 30 s between frames', async () => {
    await start();
    live.vehicles(Date.now());
    live.vehicles(Date.now() + 10_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(tr.fetches).toHaveLength(1);
    live.vehicles(Date.now() + 45_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(tr.fetches).toHaveLength(2);
  });

  it('fades out and reports reconnecting after 60 s without contact, and recovers', async () => {
    await start();
    const seen: string[] = [];
    live.status.subscribe((s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(live.vehicles(Date.now())[0].alpha).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000); // 61 s
    expect(seen[seen.length - 1]).toBe('reconnecting');
    expect(live.vehicles(Date.now())[0].alpha).toBeCloseTo(1 - 1 / 2, 1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(live.vehicles(Date.now())[0].alpha).toBe(0);

    tr.handlers.clock!({ now: Date.now() / 1000 });
    expect(live.vehicles(Date.now())[0].alpha).toBe(1);
    expect(seen[seen.length - 1]).not.toBe('reconnecting');
  });

  it('derives live or timetable from the feed status', async () => {
    await start();
    const feed = (realtime: string) =>
      ({ id: 'ch', name: 'Swiss', attribution: '', version: '', built: '', trips: 1, realtime, realtimeAge: 0, skipped: {}, error: '' }) as never;
    let s = '';
    live.status.subscribe((v) => (s = v));
    tr.handlers.status!({ feeds: [feed('off')] });
    expect(s).toBe('timetable');
    tr.handlers.status!({ feeds: [feed('stale'), feed('live')] });
    expect(s).toBe('live');
  });

  it('applies the server clock offset', async () => {
    tr.now = T0 + 110; // server is 10 s ahead of the local clock (T0 + 100)
    await start();
    const v = live.vehicles(Date.now())[0];
    const want = expected(110);
    expect(v.lon).toBeCloseTo(want.lon, 9);
    expect(v.lon).not.toBeCloseTo(expected(100).lon, 9);
  });

  it('retries a failed fetch after 2 s, 5 s, 15 s, then every 30 s, and resets on success', async () => {
    let fail = true;
    tr.fetchTrips.mockImplementation(async () => {
      tr.fetches.push({ box: view, zoom: 12 });
      if (fail) throw new Error('offline');
      return { now: tr.now, trips: tr.trips };
    });
    await start();
    expect(tr.fetches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(tr.fetches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(tr.fetches).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(tr.fetches).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(tr.fetches).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(tr.fetches).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(tr.fetches).toHaveLength(6);
    fail = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(tr.fetches).toHaveLength(7);
    expect(live.vehicles(Date.now())).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(29_000); // success: no more retries
    expect(tr.fetches).toHaveLength(7);
    // a new failure starts again at 2 s
    fail = true;
    live.wake();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(tr.fetches).toHaveLength(9);
  });

  it('cancels a pending retry when a newer request starts', async () => {
    tr.fetchTrips.mockRejectedValueOnce(new Error('offline'));
    await start();
    expect(tr.fetches).toHaveLength(0);
    live.wake(); // succeeds
    await vi.advanceTimersByTimeAsync(0);
    expect(tr.fetchTrips).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(tr.fetchTrips).toHaveBeenCalledTimes(2);
  });

  it('retries a fetch that times out', async () => {
    tr.fetchTrips.mockImplementationOnce(
      (_box, _zoom, signal?: AbortSignal) =>
        new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')))),
    );
    await start();
    expect(tr.fetchTrips).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_000 + 2_000);
    expect(tr.fetchTrips).toHaveBeenCalledTimes(2);
  });

  it('runs one refetch after the in-flight one when the stream reopens meanwhile', async () => {
    await start();
    tr.handlers.open!(); // first open, ignored
    let release!: () => void;
    tr.fetchTrips.mockImplementationOnce(
      () =>
        new Promise<TripsResponse>((resolve) => {
          release = () => resolve({ now: tr.now, trips: tr.trips });
        }),
    );
    live.wake(); // in flight
    await vi.advanceTimersByTimeAsync(0);
    tr.handlers.open!(); // reopen while in flight
    tr.handlers.open!();
    expect(tr.fetchTrips).toHaveBeenCalledTimes(2);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(tr.fetchTrips).toHaveBeenCalledTimes(3);
  });

  it('does nothing after destroy, even with a fetch in flight', async () => {
    await start();
    tr.fetchTrips.mockImplementation(
      (_box, _zoom, signal?: AbortSignal) =>
        new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')))),
    );
    live.wake(); // in flight
    await vi.advanceTimersByTimeAsync(0);
    live.setView(view, 12); // pending debounce
    const calls = tr.fetchTrips.mock.calls.length;
    const streams = tr.streams.length;
    live.destroy();
    live.setView({ ...view, minLon: 9, maxLon: 9.4 }, 12);
    live.wake();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(tr.fetchTrips.mock.calls.length).toBe(calls);
    expect(tr.streams.length).toBe(streams);
    expect(tr.streams.every((s) => s.closed)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('pinned trip', () => {
  it('survives replaceTrips until unpinned', async () => {
    await start();
    expect(live.has('ch:20261202:a')).toBe(true);
    live.pin('ch:20261202:a');
    tr.trips = [];
    live.setView({ ...view, minLon: 5.0 }, 12);
    await vi.advanceTimersByTimeAsync(300);
    expect(live.has('ch:20261202:a')).toBe(true);
    live.pin(null);
    live.setView({ ...view, minLon: 4.0 }, 12);
    await vi.advanceTimersByTimeAsync(300);
    expect(live.has('ch:20261202:a')).toBe(false);
  });

  it('is replaced by the fresh DTO when the refetched list still has it', async () => {
    await start();
    live.pin('ch:20261202:a');
    tr.trips = [trip({ line: 'S9' })];
    live.setView({ ...view, minLon: 5.0 }, 12);
    await vi.advanceTimersByTimeAsync(300);
    expect(live.vehicles(Date.now()).map((v) => v.line)).toEqual(['S9']);
  });

  it('is removed by a stream cancel event even while pinned', async () => {
    await start();
    live.pin('ch:20261202:a');
    tr.handlers.cancel!({ id: 'ch:20261202:a' });
    expect(live.has('ch:20261202:a')).toBe(false);
  });

  it('adds a trip outside the view and reports server time', () => {
    expect(live.has('ch:20261202:z')).toBe(false);
    live.addPinned(trip({ id: 'ch:20261202:z' }));
    expect(live.has('ch:20261202:z')).toBe(true);
    expect(live.serverNowMs(1000)).toBe(1000);
  });
});

describe('last contact and status text', () => {
  it('reports the time of the last server contact', async () => {
    const t = Date.now();
    expect(live.lastContactAt()).toBe(t);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(live.lastContactAt()).toBe(t);
    await start();
    tr.handlers.clock!({ now: T0 + 200 });
    expect(live.lastContactAt()).toBe(Date.now());
  });

  it('formats the age: just now under 3 s, seconds under a minute, then minutes', () => {
    expect(ageText(0)).toBe('just now');
    expect(ageText(2_999)).toBe('just now');
    expect(ageText(3_000)).toBe('3 s ago');
    expect(ageText(12_400)).toBe('12 s ago');
    expect(ageText(59_999)).toBe('59 s ago');
    expect(ageText(60_000)).toBe('1 min ago');
    expect(ageText(75_000)).toBe('1 min ago');
    expect(ageText(190_000)).toBe('3 min ago');
    expect(ageText(-500)).toBe('just now');
  });

  it('shows Checking feeds until ready, but reconnecting takes priority', () => {
    expect(statusWord('timetable', false)).toBe('Checking feeds…');
    expect(statusWord('live', false)).toBe('Delays live');
    expect(statusWord('timetable', true)).toBe('Timetable only');
    expect(statusWord('live', true)).toBe('Delays live');
    expect(statusWord('reconnecting', false)).toBe('Reconnecting…');
    expect(statusWord('reconnecting', true)).toBe('Reconnecting…');
  });
});
