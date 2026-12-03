import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Box, Stop, StopBoard, StopsResponse } from './api';
import { boardModel, nameShown, pickStop, stopShown, stopTier, StopsView } from './stops';

const stop = (id: string, modes: string[], lon = 6.14, lat = 46.21): Stop => ({ id, name: id, lon, lat, modes });

describe('stopTier', () => {
  it('ranks a stop by its biggest mode', () => {
    expect(stopTier(['rail'])).toBe(0);
    expect(stopTier(['bus', 'rail'])).toBe(0);
    expect(stopTier(['tram', 'bus'])).toBe(1);
    expect(stopTier(['metro'])).toBe(1);
    expect(stopTier(['boat'])).toBe(1);
    expect(stopTier(['funicular'])).toBe(1);
    expect(stopTier(['cablecar'])).toBe(1);
    expect(stopTier(['bus'])).toBe(2);
    expect(stopTier([])).toBe(2);
    expect(stopTier(null)).toBe(2);
  });
});

describe('stopShown', () => {
  // the same thresholds as the server's StopModesForZoom
  it.each([
    [7.9, [false, false, false]],
    [8, [true, false, false]],
    [10.9, [true, false, false]],
    [11, [true, true, false]],
    [12.9, [true, true, false]],
    [13, [true, true, true]],
  ])('at zoom %s', (zoom, want) => {
    expect([0, 1, 2].map((t) => stopShown(t as 0 | 1 | 2, zoom))).toEqual(want);
  });
});

describe('nameShown', () => {
  it('names come later than markers, bigger modes first', () => {
    for (const tier of [0, 1, 2] as const) {
      let first = 0;
      for (let z = 0; z <= 22 && !first; z += 0.25) if (nameShown(tier, z)) first = z;
      let marker = 0;
      for (let z = 0; z <= 22 && !marker; z += 0.25) if (stopShown(tier, z)) marker = z;
      expect(first, `tier ${tier}`).toBeGreaterThan(marker);
    }
    expect(nameShown(0, 11)).toBe(true);
    expect(nameShown(1, 11)).toBe(false);
    expect(nameShown(1, 14)).toBe(true);
    expect(nameShown(2, 14)).toBe(false);
    expect(nameShown(2, 16)).toBe(true);
  });
});

describe('pickStop', () => {
  const at = [
    { id: 'a', x: 100, y: 100 },
    { id: 'b', x: 110, y: 100 },
    { id: 'c', x: 300, y: 300 },
  ];
  it('takes the nearest within the radius, or nothing', () => {
    expect(pickStop(at, 3, 102, 100, 16)).toBe('a');
    expect(pickStop(at, 3, 108, 100, 16)).toBe('b');
    expect(pickStop(at, 3, 200, 200, 16)).toBeNull();
    expect(pickStop(at, 3, 316, 300, 16)).toBe('c');
    expect(pickStop(at, 3, 317, 300, 16)).toBeNull();
  });
  it('looks only at the first n', () => {
    expect(pickStop(at, 2, 300, 300, 16)).toBeNull();
  });
});

const box = (minLon: number, minLat: number, maxLon: number, maxLat: number): Box => ({ minLon, minLat, maxLon, maxLat });

function view(answer: (b: Box, zoom: number) => StopsResponse | Promise<StopsResponse> = () => ({ stops: [stop('a', ['rail'])], truncated: false })) {
  const fetchStops = vi.fn(async (b: Box, zoom: number, _signal?: AbortSignal) => answer(b, zoom));
  const changed = vi.fn();
  const v = new StopsView({ fetchStops }, changed);
  return { v, fetchStops, changed };
}
const flush = () => vi.advanceTimersByTimeAsync(0);
/** Lets the 300 ms a view waits before it is asked for go by. */
const quiet = () => vi.advanceTimersByTimeAsync(300);

describe('StopsView', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('asks for a box wider than the view and keeps the answer', async () => {
    const { v, fetchStops, changed } = view();
    v.setView(box(6, 46, 7, 46.5), 12);
    expect(fetchStops).toHaveBeenCalledTimes(1);
    const [asked, zoom] = fetchStops.mock.calls[0];
    expect(zoom).toBe(12);
    expect(asked.minLon).toBeLessThan(6);
    expect(asked.maxLon).toBeGreaterThan(7);
    expect(asked.minLat).toBeLessThan(46);
    expect(asked.maxLat).toBeGreaterThan(46.5);
    await flush();
    expect(v.stops.map((s) => s.id)).toEqual(['a']);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('does not ask again while the view stays inside what it has, at the same detail', async () => {
    const { v, fetchStops } = view();
    v.setView(box(6, 46, 7, 46.5), 12);
    await flush();
    v.setView(box(6.1, 46.05, 7.1, 46.55), 12.4); // a small pan and zoom
    expect(fetchStops).toHaveBeenCalledTimes(1);
    v.setView(box(8, 47, 9, 47.5), 12); // far away
    await quiet();
    expect(fetchStops).toHaveBeenCalledTimes(2);
  });

  it('asks again when the zoom crosses to another set of stops', async () => {
    const { v, fetchStops } = view();
    v.setView(box(6, 46, 7, 46.5), 12);
    await flush();
    v.setView(box(6.2, 46.1, 6.6, 46.3), 13.2); // bus stops join
    await quiet();
    expect(fetchStops).toHaveBeenCalledTimes(2);
    await flush();
    v.setView(box(6.2, 46.1, 6.6, 46.3), 10); // back to rail only: a wider box is needed anyway
    await quiet();
    expect(fetchStops).toHaveBeenCalledTimes(3);
  });

  it('asks on every move when the answer was cut short', async () => {
    const { v, fetchStops } = view(() => ({ stops: [stop('a', ['rail'])], truncated: true }));
    v.setView(box(6, 46, 7, 46.5), 12);
    await flush();
    v.setView(box(6.01, 46, 7.01, 46.5), 12);
    await quiet();
    expect(fetchStops).toHaveBeenCalledTimes(2);
  });

  it('asks nothing and holds nothing when zoomed far out', async () => {
    const { v, fetchStops, changed } = view();
    v.setView(box(6, 46, 7, 46.5), 12);
    await flush();
    v.setView(box(0, 40, 15, 50), 6);
    await quiet();
    expect(fetchStops).toHaveBeenCalledTimes(1);
    expect(v.stops).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(2);
    v.setView(box(6, 46, 7, 46.5), 12); // and back: asked again
    await quiet();
    expect(fetchStops).toHaveBeenCalledTimes(2);
  });

  it('a newer view cancels the request under way, and its late answer is dropped', async () => {
    const resolvers: ((r: StopsResponse) => void)[] = [];
    const { v, fetchStops } = view(() => new Promise<StopsResponse>((r) => resolvers.push(r)));
    v.setView(box(6, 46, 7, 46.5), 12);
    v.setView(box(8, 47, 9, 47.5), 12);
    await quiet();
    expect(fetchStops.mock.calls[0][2]?.aborted).toBe(true);
    resolvers[0]({ stops: [stop('old', ['rail'])], truncated: false });
    await flush();
    expect(v.stops).toEqual([]);
    resolvers[1]({ stops: [stop('new', ['rail'])], truncated: false });
    await flush();
    expect(v.stops.map((s) => s.id)).toEqual(['new']);
  });

  it('a failed request is tried again on the next move', async () => {
    let fail = true;
    const { v, fetchStops } = view(() => {
      if (fail) throw new Error('offline');
      return { stops: [stop('a', ['rail'])], truncated: false };
    });
    v.setView(box(6, 46, 7, 46.5), 12);
    await flush();
    fail = false;
    v.setView(box(6, 46, 7, 46.5), 12);
    await quiet();
    expect(fetchStops).toHaveBeenCalledTimes(2);
    await flush();
    expect(v.stops.length).toBe(1);
  });

  it('asks for the first view at once, and for a later one after 300 ms without another', async () => {
    const { v, fetchStops } = view();
    v.setView(box(6, 46, 7, 46.5), 12);
    expect(fetchStops).toHaveBeenCalledTimes(1);
    await flush();
    v.setView(box(8, 47, 9, 47.5), 12);
    await vi.advanceTimersByTimeAsync(200);
    v.setView(box(9, 47, 10, 47.5), 12);
    await vi.advanceTimersByTimeAsync(299);
    expect(fetchStops).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchStops).toHaveBeenCalledTimes(2);
    expect(fetchStops.mock.calls[1][0].minLon).toBeLessThan(9); // the last view, not the one in between
    expect(fetchStops.mock.calls[1][0].minLon).toBeGreaterThan(8.5);
  });

  it('asks nothing after destroy', async () => {
    const { v, fetchStops } = view();
    v.setView(box(6, 46, 7, 46.5), 12);
    await flush();
    v.setView(box(8, 47, 9, 47.5), 12);
    v.destroy();
    await quiet();
    expect(fetchStops).toHaveBeenCalledTimes(1);
  });

  it('keeps the asked box inside the world', () => {
    const { v, fetchStops } = view();
    v.setView(box(-179, -84, 179, 84), 12);
    const [asked] = fetchStops.mock.calls[0];
    expect(asked.minLon).toBeGreaterThanOrEqual(-180);
    expect(asked.maxLon).toBeLessThanOrEqual(180);
    expect(asked.minLat).toBeGreaterThanOrEqual(-90);
    expect(asked.maxLat).toBeLessThanOrEqual(90);
  });
});

const T0 = 1795993200; // 2026-12-02 00:00 +01:00
const dep = (over: Partial<StopBoard['departures'][number]>) => ({
  trip: 't',
  line: '12',
  category: 'T',
  mode: 'tram',
  headsign: 'Plainpalais',
  operator: 'TPG',
  time: T0 + 10 * 3600,
  delay: 0,
  realtime: false,
  ...over,
});
const board = (departures: StopBoard['departures']): StopBoard => ({
  id: '8501008',
  name: 'Genève',
  lon: 6.14,
  lat: 46.21,
  modes: ['rail', 'tram'],
  now: T0 + 8 * 3600,
  departures,
});

describe('boardModel', () => {
  it('names the stop and what calls there', () => {
    const m = boardModel(board([]), T0 + 8 * 3600, false);
    expect(m.title).toBe('Genève');
    expect(m.kinds).toBe('Train, tram');
    expect(m.rows).toEqual([]);
  });

  it('gives each departure its line, destination, platform and Zurich time', () => {
    const m = boardModel(board([dep({ trip: 'a', platform: '3' }), dep({ trip: 'b', line: 'IC 1', category: 'IC', mode: 'rail', headsign: 'St. Gallen', time: T0 + 10 * 3600 + 120 })]), T0 + 8 * 3600, false);
    expect(m.rows.map((r) => [r.trip, r.title, r.destination, r.platform, r.scheduled, r.expected])).toEqual([
      ['a', 'T 12', 'Plainpalais', '3', '10:00', null],
      ['b', 'IC 1', 'St. Gallen', '', '10:02', null],
    ]);
    expect(m.rows[0].color).toMatch(/^rgb\(\d+ \d+ \d+\)$/);
  });

  it('shows the expected time only with real-time data, while live, and when the minute differs', () => {
    const late = dep({ delay: 180, realtime: true });
    expect(boardModel(board([late]), T0 + 8 * 3600, true).rows[0].expected).toBe('10:03');
    expect(boardModel(board([late]), T0 + 8 * 3600, false).rows[0].expected).toBeNull();
    expect(boardModel(board([dep({ delay: 180, realtime: false })]), T0 + 8 * 3600, true).rows[0].expected).toBeNull();
    expect(boardModel(board([dep({ delay: 20, realtime: true })]), T0 + 8 * 3600, true).rows[0].expected).toBeNull();
  });

  it('drops what has left since the board was fetched', () => {
    const ds = [dep({ trip: 'a', time: T0 + 8 * 3600 + 60 }), dep({ trip: 'b', time: T0 + 8 * 3600 + 60, delay: 300, realtime: true }), dep({ trip: 'c' })];
    const ids = (now: number, live: boolean) => boardModel(board(ds), now, live).rows.map((r) => r.trip);
    expect(ids(T0 + 8 * 3600, true)).toEqual(['a', 'b', 'c']);
    expect(ids(T0 + 8 * 3600 + 120, true)).toEqual(['b', 'c']); // b is late and still to come
    expect(ids(T0 + 8 * 3600 + 120, false)).toEqual(['c']); // without live data only the timetable counts
  });

  it('marks a cancelled trip', () => {
    expect(boardModel(board([dep({ cancelled: true })]), T0 + 8 * 3600, true).rows[0].cancelled).toBe(true);
  });
});
