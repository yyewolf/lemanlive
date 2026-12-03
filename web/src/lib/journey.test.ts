import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Geolocator,
  JourneyError,
  changesText,
  dayMark,
  dayOffset,
  clockTime,
  delayText,
  distanceText,
  durationText,
  fetchJourneys,
  fetchShapes,
  journeyFeatures,
  journeyGeometry,
  journeySummary,
  legRows,
  slicePath,
  type GeoState,
  type Journey,
  type Leg,
  type TripShape,
} from './journey';

// 2026-12-02 08:00:00 Europe/Zurich
const T8 = Date.UTC(2026, 11, 2, 7, 0, 0) / 1000;
const min = (n: number) => T8 + n * 60;

const origin = { name: '', lat: 46.2104, lon: 6.1426 };
const cornavin = { id: 'GE', name: 'Genève, gare Cornavin', lat: 46.2102, lon: 6.1424 };
const renens = { id: 'RE', name: 'Renens VD', lat: 46.537, lon: 6.579 };
const renens2 = { id: 'RE:2', name: 'Renens VD', lat: 46.537, lon: 6.579 };
const flon = { id: 'FL', name: 'Lausanne-Flon', lat: 46.5205, lon: 6.63 };
const bus = { id: 'BU', name: 'Lausanne, Flon', lat: 46.521, lon: 6.631 };
const ouchy = { id: 'OU', name: 'Lausanne, Ouchy', lat: 46.507, lon: 6.627 };

const trip = (over: Partial<Extract<Leg, { kind: 'ride' }>['trip']> = {}) => ({
  id: 'ch:20261202:ir90', line: 'IR90', category: 'IR', mode: 'rail', headsign: 'Brig', operator: 'SBB', board: 0, alight: 3, stops: 2, ...over,
});

const walk = (from: Leg['from'], to: Leg['to'], dep: number, seconds: number, metres: number): Leg => ({
  kind: 'walk', from, to, dep, arr: dep + seconds, metres, seconds,
});
const ride = (from: Leg['from'], to: Leg['to'], dep: number, arr: number, t = trip()): Leg => ({ kind: 'ride', from, to, dep, arr, trip: t });

const journey = (legs: Leg[]): Journey => ({
  dep: legs[0].dep,
  arr: legs[legs.length - 1].arr,
  changes: Math.max(0, legs.filter((l) => l.kind === 'ride').length - 1),
  legs,
});

afterEach(() => vi.unstubAllGlobals());

describe('fetchJourneys', () => {
  const answer = (status: number, body: unknown) => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));
    vi.stubGlobal('fetch', f);
    return f;
  };

  it('asks with lat,lon, the stop and the time, and narrows the answer', async () => {
    const f = answer(200, { now: 1.5, at: 1, from: origin, to: cornavin, journeys: null });
    const r = await fetchJourneys({ lat: 46.2104, lon: 6.1426 }, 'ch:1:sloid:1181', { at: new Date('2026-12-02T08:00:00+01:00') });
    const url = new URL(f.mock.calls[0][0], 'http://x');
    expect(url.pathname).toBe('/api/journeys');
    expect(url.searchParams.get('from')).toBe('46.2104,6.1426');
    expect(url.searchParams.get('to')).toBe('ch:1:sloid:1181');
    expect(url.searchParams.get('at')).toBe('2026-12-02T07:00:00.000Z');
    expect(r.journeys).toEqual([]);
    expect(r.to.name).toBe('Genève, gare Cornavin');
  });

  it('leaves the time out when none is given, so the server uses its own clock', async () => {
    const f = answer(200, { now: 1, at: 1, from: origin, to: cornavin, journeys: [] });
    await fetchJourneys({ lat: 1, lon: 2 }, 'GE');
    expect(new URL(f.mock.calls[0][0], 'http://x').searchParams.has('at')).toBe(false);
  });

  it('keeps the legs of each journey', async () => {
    const j = journey([walk(origin, cornavin, min(2), 120, 100), ride(cornavin, renens, min(5), min(37))]);
    answer(200, { now: 1, at: 1, from: origin, to: renens, journeys: [{ ...j, legs: j.legs }, { dep: 1, arr: 2, changes: 0, legs: null }] });
    const r = await fetchJourneys({ lat: 1, lon: 2 }, 'RE');
    expect(r.journeys[0].legs).toHaveLength(2);
    expect(r.journeys[1].legs).toEqual([]);
  });

  it('tells the errors apart', async () => {
    const kind = async () => {
      try {
        await fetchJourneys({ lat: 1, lon: 2 }, 'x');
      } catch (e) {
        expect(e).toBeInstanceOf(JourneyError);
        return (e as JourneyError).kind;
      }
      return 'none';
    };
    answer(404, { status: 404, detail: 'unknown stop' });
    expect(await kind()).toBe('unknown-stop');
    answer(422, { status: 422, detail: 'from: no stop within 4 km of the origin' });
    expect(await kind()).toBe('no-stop-near');
    answer(422, { status: 422, detail: 'at: want an RFC 3339 time' });
    expect(await kind()).toBe('invalid');
    answer(500, { status: 500 });
    expect(await kind()).toBe('failed');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    expect(await kind()).toBe('failed');
  });

  it('lets an abort through as it is', async () => {
    const abort = new DOMException('aborted', 'AbortError');
    vi.stubGlobal('fetch', vi.fn(async () => { throw abort; }));
    await expect(fetchJourneys({ lat: 1, lon: 2 }, 'x')).rejects.toBe(abort);
  });
});

describe('formatting', () => {
  it('shows clock times in Swiss time', () => {
    expect(clockTime(T8)).toBe('08:00');
    expect(clockTime(min(16 * 60 + 5))).toBe('00:05');
  });
  it('shows durations in minutes, then hours', () => {
    expect(durationText(20)).toBe('1 min');
    expect(durationText(6 * 60)).toBe('6 min');
    expect(durationText(6 * 60 + 29)).toBe('6 min');
    expect(durationText(6 * 60 + 31)).toBe('7 min');
    expect(durationText(3600)).toBe('1 h');
    expect(durationText(3600 + 5 * 60)).toBe('1 h 05 min');
    expect(durationText(2 * 3600 + 45 * 60)).toBe('2 h 45 min');
    expect(durationText(59 * 60 + 40)).toBe('1 h');
  });
  it('shows distances to 10 m, then in kilometres', () => {
    expect(distanceText(4)).toBe('10 m');
    expect(distanceText(27)).toBe('30 m');
    expect(distanceText(354)).toBe('350 m');
    expect(distanceText(996)).toBe('1.0 km');
    expect(distanceText(1240)).toBe('1.2 km');
  });
  it('names the changes', () => {
    expect(changesText(journey([ride(cornavin, renens, min(5), min(37))]))).toBe('Direct');
    expect(changesText({ ...journey([ride(cornavin, renens, min(5), min(37))]), changes: 1 })).toBe('1 change');
    expect(changesText({ ...journey([ride(cornavin, renens, min(5), min(37))]), changes: 3 })).toBe('3 changes');
    expect(changesText(journey([walk(origin, cornavin, T8, 300, 250)]))).toBe('On foot');
  });
  it('shows a delay only from a minute on', () => {
    expect(delayText(undefined)).toBe('');
    expect(delayText(20)).toBe('');
    expect(delayText(-20)).toBe('');
    expect(delayText(180)).toBe('+3 min');
    expect(delayText(-120)).toBe('−2 min');
  });
  it('summarises a journey', () => {
    const j = journey([walk(origin, cornavin, min(2), 180, 150), ride(cornavin, renens, min(5), min(37))]);
    expect(journeySummary(j)).toEqual({ times: '08:02 – 08:37', dep: '08:02', arr: '08:37', depDay: 0, arrDay: 0, duration: '35 min', changes: 'Direct' });
  });
  it('counts the calendar days from the asked time, in Swiss time', () => {
    expect(dayOffset(T8, T8)).toBe(0);
    expect(dayOffset(min(15 * 60 + 59), T8)).toBe(0); // 23:59
    expect(dayOffset(min(16 * 60), T8)).toBe(1); // 00:00
    expect(dayOffset(min(40 * 60), T8)).toBe(2);
    expect(dayOffset(T8, min(16 * 60))).toBe(0); // never negative
    // asked at 23:30 UTC, which is already the next day in Zurich
    expect(dayOffset(Date.UTC(2026, 11, 2, 23, 40) / 1000, Date.UTC(2026, 11, 2, 23, 30) / 1000)).toBe(0);
    // the 23-hour day of the spring clock change is still one day
    expect(dayOffset(Date.UTC(2027, 2, 28, 12) / 1000, Date.UTC(2027, 2, 27, 12) / 1000)).toBe(1);
  });
  it('labels a later day', () => {
    expect(dayMark(0)).toBeNull();
    expect(dayMark(1)).toEqual({ text: '+1', label: 'next day' });
    expect(dayMark(2)).toEqual({ text: '+2', label: '2 days later' });
  });
  it('marks a journey that leaves or arrives on a later day than asked', () => {
    const night = journey([ride(cornavin, renens, min(15 * 60 + 50), min(16 * 60 + 30))]); // 23:50 to 00:30
    expect(journeySummary(night, T8)).toMatchObject({ dep: '23:50', arr: '00:30', depDay: 0, arrDay: 1 });
    expect(journeySummary(night, min(16 * 60 + 10))).toMatchObject({ depDay: 0, arrDay: 0 });
    const rows = legRows(night, 'Renens VD', T8);
    expect(rows[0]).toMatchObject({ board: { time: '23:50', day: 0 }, alight: { time: '00:30', day: 1 } });
    expect(rows[1]).toMatchObject({ kind: 'arrive', time: '00:30', day: 1 });
    // without an asked time the journey's own departure is the reference
    expect(legRows(night, 'x')[0]).toMatchObject({ board: { day: 0 }, alight: { day: 1 } });
  });
});

describe('legRows', () => {
  it('lists the walk, the ride and the arrival', () => {
    const j = journey([walk(origin, cornavin, min(2), 180, 150), ride(cornavin, renens, min(5), min(37), trip({ depDelay: 120, arrDelay: 0 }))]);
    const rows = legRows(j, 'Renens VD');
    expect(rows.map((r) => r.kind)).toEqual(['walk', 'ride', 'arrive']);
    expect(rows[0]).toMatchObject({ kind: 'walk', title: 'Walk 3 min', detail: '150 m to Genève, gare Cornavin' });
    expect(rows[1]).toMatchObject({
      kind: 'ride',
      tripId: 'ch:20261202:ir90',
      title: 'IR90',
      headsign: 'Brig',
      board: { time: '08:05', name: 'Genève, gare Cornavin', delay: '+2 min' },
      alight: { time: '08:37', name: 'Renens VD', delay: '' },
      stops: '2 stops',
    });
    expect(rows[2]).toMatchObject({ kind: 'arrive', time: '08:37', name: 'Renens VD' });
  });

  it('puts a change with its waiting time between two rides at one stop', () => {
    const j = journey([
      ride(cornavin, renens, min(5), min(37)),
      ride(renens, flon, min(41), min(50), trip({ id: 'm1', line: 'm1', category: 'M', mode: 'metro', headsign: 'Lausanne-Flon', stops: 0 })),
    ]);
    const rows = legRows(j, 'Lausanne-Flon');
    expect(rows.map((r) => r.kind)).toEqual(['ride', 'change', 'ride', 'arrive']);
    expect(rows[1]).toMatchObject({ kind: 'change', title: 'Change · 4 min' });
    expect(rows[2]).toMatchObject({ title: 'm1', stops: 'Non-stop' });
  });

  it('treats a walk of a few metres between platforms as a plain change', () => {
    const j = journey([ride(cornavin, renens, min(5), min(37)), walk(renens, renens2, min(37), 11, 10), ride(renens2, flon, min(41), min(50))]);
    expect(legRows(j, 'x').map((r) => r.kind)).toEqual(['ride', 'change', 'ride', 'arrive']);
    expect(legRows(j, 'x')[1]).toMatchObject({ title: 'Change · 4 min' });
  });

  it('shows a real walk between two rides as a change on foot', () => {
    const j = journey([ride(cornavin, flon, min(5), min(40)), walk(flon, bus, min(40), 150, 140), ride(bus, ouchy, min(46), min(55), trip({ stops: 1 }))]);
    const rows = legRows(j, 'x');
    expect(rows.map((r) => r.kind)).toEqual(['ride', 'walk', 'ride', 'arrive']);
    expect(rows[1]).toMatchObject({ title: 'Change · 6 min', detail: 'Walk 3 min, 140 m to Lausanne, Flon' });
    expect(rows[2]).toMatchObject({ stops: '1 stop' });
  });

  it('names the destination on a last walk and on a journey on foot', () => {
    const j = journey([ride(cornavin, flon, min(5), min(40)), walk(flon, bus, min(40), 180, 140)]);
    const rows = legRows(j, 'Lausanne, Flon');
    expect(rows.map((r) => r.kind)).toEqual(['ride', 'walk', 'arrive']);
    expect(rows[1]).toMatchObject({ title: 'Walk 3 min' });
    expect(rows[2]).toMatchObject({ time: '08:43', name: 'Lausanne, Flon' });
    expect(legRows(journey([walk(origin, cornavin, T8, 300, 250)]), 'Genève, gare Cornavin').map((r) => r.kind)).toEqual(['walk', 'arrive']);
  });

  it('gives each ride the colour of its line and an ink that reads on it', () => {
    const j = journey([ride(cornavin, renens, min(5), min(37), trip({ color: '#ffee00' })), ride(renens, flon, min(41), min(50), trip({ color: '#102030' }))]);
    const rows = legRows(j, 'x').filter((r) => r.kind === 'ride');
    expect(rows[0]).toMatchObject({ color: 'rgb(255, 238, 0)', ink: '#000' });
    expect(rows[1].kind === 'ride' && rows[1].ink).toBe('#fff');
  });
});

describe('slicePath', () => {
  // three points on the equator: 0, about 111 m and about 222 m along
  const line: [number, number][] = [[0, 0], [0.001, 0], [0.002, 0]];
  it('cuts a path between two distances, interpolating the ends', () => {
    const cut = slicePath(line, 55.6, 166.8);
    expect(cut).toHaveLength(3);
    expect(cut[0][0]).toBeCloseTo(0.0005, 5);
    expect(cut[1]).toEqual([0.001, 0]);
    expect(cut[2][0]).toBeCloseTo(0.0015, 5);
  });
  it('keeps whole paths and clamps', () => {
    expect(slicePath(line, 0, 1e9)).toEqual(line);
    expect(slicePath(line, -5, 111.19)).toHaveLength(2);
  });
  it('gives a point twice for an empty span, never an empty path', () => {
    const cut = slicePath(line, 111.195, 111.195);
    expect(cut).toHaveLength(2);
    expect(cut[0]).toEqual(cut[1]);
    expect(slicePath([], 0, 1)).toEqual([]);
  });
});

describe('journeyGeometry', () => {
  const shape: TripShape = {
    path: [[6.1424, 46.2102], [6.3, 46.3], [6.579, 46.537], [6.63, 46.52]],
    stops: [[0, 0, 0], [600, 600, 15000], [1200, 1200, 48000], [1800, 1800, 52000]],
  };
  const j = journey([
    walk(origin, cornavin, min(2), 180, 27),
    ride(cornavin, renens, min(5), min(37), trip({ board: 0, alight: 2 })),
    walk(renens, renens2, min(37), 30, 20),
  ]);

  it('follows the trip between the board and alight stops and draws walks straight', () => {
    const g = journeyGeometry(j, () => shape);
    expect(g.rides).toHaveLength(1);
    expect(g.rides[0].tripId).toBe('ch:20261202:ir90');
    expect(g.rides[0].path[0]).toEqual([6.1424, 46.2102]);
    expect(g.rides[0].path).toHaveLength(3);
    expect(g.rides[0].path[2][0]).toBeCloseTo(6.579, 1);
    expect(g.walks).toEqual([
      [[6.1426, 46.2104], [6.1424, 46.2102]],
      [[6.579, 46.537], [6.579, 46.537]],
    ]);
    expect(g.rides[0].color).toEqual([245, 0, 0]); // SBB red for rail without a line colour
  });

  it('draws a straight line while the trip shape is not known, or does not fit', () => {
    const straight = [[cornavin.lon, cornavin.lat], [renens.lon, renens.lat]];
    expect(journeyGeometry(j, () => undefined).rides[0].path).toEqual(straight);
    expect(journeyGeometry(j, () => ({ path: shape.path, stops: shape.stops.slice(0, 2) })).rides[0].path).toEqual(straight);
    expect(journeyGeometry(j, () => ({ path: [], stops: shape.stops })).rides[0].path).toEqual(straight);
  });

  it('bounds everything drawn', () => {
    const g = journeyGeometry(j, () => shape);
    expect(g.bounds[0]).toBeCloseTo(6.1424, 4);
    expect(g.bounds[1]).toBeCloseTo(46.2102, 4);
    expect(g.bounds[2]).toBeCloseTo(6.579, 1);
    expect(g.bounds[3]).toBeCloseTo(46.537, 1);
  });
});

describe('journeyFeatures', () => {
  it('makes one line per ride, with its colour, and one per walk', () => {
    const f = journeyFeatures({
      rides: [{ tripId: 'a', color: [245, 0, 0], path: [[6, 46], [6.1, 46.1]] }],
      walks: [[[6.1, 46.1], [6.2, 46.2]]],
      bounds: [6, 46, 6.2, 46.2],
    });
    expect(f.type).toBe('FeatureCollection');
    expect(f.features).toEqual([
      { type: 'Feature', properties: { kind: 'ride', tripId: 'a', color: 'rgb(245, 0, 0)' }, geometry: { type: 'LineString', coordinates: [[6, 46], [6.1, 46.1]] } },
      { type: 'Feature', properties: { kind: 'walk' }, geometry: { type: 'LineString', coordinates: [[6.1, 46.1], [6.2, 46.2]] } },
    ]);
  });
  it('is empty for no journey', () => {
    expect(journeyFeatures(null).features).toEqual([]);
  });
});

describe('fetchShapes', () => {
  it('loads each ridden trip once and skips the ones that fail', async () => {
    const j = journey([
      ride(cornavin, renens, min(5), min(37), trip({ id: 'a' })),
      ride(renens, flon, min(41), min(50), trip({ id: 'b' })),
      ride(flon, ouchy, min(55), min(60), trip({ id: 'a' })),
    ]);
    const asked: string[] = [];
    const shapes = await fetchShapes(j, async (id) => {
      asked.push(id);
      if (id === 'b') throw new Error('HTTP 500');
      // "_p~iF~ps|U_ulLnnqC" is the polyline of (38.5, -120.2), (40.7, -120.95)
      return { path: '_p~iF~ps|U_ulLnnqC', stops: [[0, 0, 0], [60, 60, 1000]] } as never;
    });
    expect(asked.sort()).toEqual(['a', 'b']);
    expect(shapes.get('a')?.path).toEqual([[-120.2, 38.5], [-120.95, 40.7]]);
    expect(shapes.get('a')?.stops).toHaveLength(2);
    expect(shapes.has('b')).toBe(false);
  });
});

describe('Geolocator', () => {
  const fakeGeo = () => {
    const calls: { ok: PositionCallback; fail: PositionErrorCallback; options?: PositionOptions }[] = [];
    const geo = { getCurrentPosition: (ok: PositionCallback, fail: PositionErrorCallback, options?: PositionOptions) => void calls.push({ ok, fail, options }) };
    return { geo: geo as unknown as Geolocation, calls };
  };
  const fix = (lat: number, lon: number, accuracy = 12) => ({ coords: { latitude: lat, longitude: lon, accuracy } }) as GeolocationPosition;

  it('asks nothing until a position is wanted', () => {
    const { geo, calls } = fakeGeo();
    const g = new Geolocator(geo);
    expect(g.state).toEqual({ status: 'idle' });
    expect(calls).toHaveLength(0);
  });

  it('goes from locating to located', async () => {
    const { geo, calls } = fakeGeo();
    const seen: GeoState['status'][] = [];
    const g = new Geolocator(geo, (s) => seen.push(s.status));
    const done = g.locate();
    expect(g.state.status).toBe('locating');
    calls[0].ok(fix(46.2, 6.1));
    expect(await done).toEqual({ status: 'located', position: { lat: 46.2, lon: 6.1 }, accuracy: 12 });
    expect(seen).toEqual(['locating', 'located']);
  });

  const refused = { code: 1, PERMISSION_DENIED: 1 } as GeolocationPositionError;
  const timedOut = { code: 3, PERMISSION_DENIED: 1 } as GeolocationPositionError;
  const noFix = { code: 2, PERMISSION_DENIED: 1 } as GeolocationPositionError;
  const permissions = (state: string | Error) =>
    ({ query: async () => (state instanceof Error ? Promise.reject(state) : { state }) }) as unknown as Permissions;

  it('reports a refusal as denied, without trying again', async () => {
    const { geo, calls } = fakeGeo();
    const g = new Geolocator(geo);
    const done = g.locate();
    calls[0].fail(refused);
    expect((await done).status).toBe('denied');
    expect(calls).toHaveLength(1);
  });

  it('asks precisely first, then once more coarsely and accepting an older fix', async () => {
    const { geo, calls } = fakeGeo();
    const seen: GeoState['status'][] = [];
    const g = new Geolocator(geo, (s) => seen.push(s.status));
    const done = g.locate();
    expect(calls[0].options).toMatchObject({ enableHighAccuracy: true });
    calls[0].fail(timedOut);
    await Promise.resolve();
    expect(calls).toHaveLength(2);
    expect(calls[1].options?.enableHighAccuracy).toBe(false);
    expect(calls[1].options?.maximumAge).toBeGreaterThanOrEqual(5 * 60_000);
    expect(calls[1].options?.timeout).toBeGreaterThanOrEqual(15_000);
    expect(g.state.status).toBe('locating');
    calls[1].ok(fix(46.2, 6.1, 1500));
    expect(await done).toEqual({ status: 'located', position: { lat: 46.2, lon: 6.1 }, accuracy: 1500 });
    expect(seen).toEqual(['locating', 'located']);
  });

  it('fails only when the coarse request fails too', async () => {
    const { geo, calls } = fakeGeo();
    const g = new Geolocator(geo);
    const done = g.locate();
    calls[0].fail(noFix);
    await Promise.resolve();
    calls[1].fail(timedOut);
    expect((await done).status).toBe('failed');
    expect(calls).toHaveLength(2);
  });

  it('a refusal of the coarse request is a refusal', async () => {
    const { geo, calls } = fakeGeo();
    const g = new Geolocator(geo);
    const done = g.locate();
    calls[0].fail(timedOut);
    await Promise.resolve();
    calls[1].fail(refused);
    expect((await done).status).toBe('denied');
  });

  it('does not ask on a page that is not served securely: the browser would refuse without a word', async () => {
    const { geo, calls } = fakeGeo();
    const g = new Geolocator(geo, undefined, { secure: false });
    expect((await g.locate()).status).toBe('insecure');
    expect(calls).toHaveLength(0);
  });

  it('tells a refusal stored in the browser settings from one given just now', async () => {
    let { geo, calls } = fakeGeo();
    let done = new Geolocator(geo, undefined, { secure: true, permissions: permissions('denied') }).locate();
    calls[0].fail(refused);
    expect((await done).status).toBe('blocked');

    ({ geo, calls } = fakeGeo());
    done = new Geolocator(geo, undefined, { secure: true, permissions: permissions('prompt') }).locate();
    calls[0].fail(refused);
    expect((await done).status).toBe('denied');
  });

  it('does without the Permissions API when it is missing or throws', async () => {
    for (const p of [null, permissions(new TypeError('not supported'))]) {
      const { geo, calls } = fakeGeo();
      const done = new Geolocator(geo, undefined, { secure: true, permissions: p }).locate();
      calls[0].fail(refused);
      expect((await done).status).toBe('denied');
    }
  });

  it('is unavailable without the browser API', async () => {
    const g = new Geolocator(null);
    expect((await g.locate()).status).toBe('unavailable');
  });

  it('shares one request between callers', async () => {
    const { geo, calls } = fakeGeo();
    const g = new Geolocator(geo);
    const a = g.locate();
    const b = g.locate();
    expect(calls).toHaveLength(1);
    calls[0].ok(fix(1, 2));
    expect(await a).toEqual(await b);
  });
});
