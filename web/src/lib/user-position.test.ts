import { describe, expect, it } from 'vitest';
import { M_PER_DEG_LAT } from './geo';
import type { GeoState } from './journey';
import { LOCATE_LABEL, UserPosition, accuracyRing, inArea, locateState } from './user-position';

type Ask = { ok: (lat: number, lon: number, accuracy?: number) => void; fail: (code: number) => void; options?: PositionOptions };

/** A Geolocation answered by hand, a page that can be hidden, and a Permissions API that says `permission`. */
function setup(opts: { permission?: string | null | Error; secure?: boolean; hidden?: boolean } = {}) {
  const asks: Ask[] = [];
  const watches = new Map<number, Ask>();
  let nextWatch = 1;
  const cleared: number[] = [];
  const ask = (ok: PositionCallback, fail?: PositionErrorCallback | null, options?: PositionOptions): Ask => ({
    ok: (lat, lon, accuracy = 20) => ok({ coords: { latitude: lat, longitude: lon, accuracy } } as GeolocationPosition),
    fail: (code) => fail?.({ code, PERMISSION_DENIED: 1 } as GeolocationPositionError),
    options,
  });
  const geolocation = {
    getCurrentPosition: (ok: PositionCallback, fail?: PositionErrorCallback | null, o?: PositionOptions) => void asks.push(ask(ok, fail, o)),
    watchPosition: (ok: PositionCallback, fail?: PositionErrorCallback | null, o?: PositionOptions) => {
      watches.set(nextWatch, ask(ok, fail, o));
      return nextWatch++;
    },
    clearWatch: (id: number) => {
      cleared.push(id);
      watches.delete(id);
    },
  } as unknown as Geolocation;
  const page = {
    hidden: opts.hidden ?? false,
    onchange: () => {},
    addEventListener(_: string, fn: () => void) {
      this.onchange = fn;
    },
    removeEventListener() {
      this.onchange = () => {};
    },
  };
  const p = opts.permission;
  const permissions =
    p === null || p === undefined ? null : ({ query: async () => (p instanceof Error ? Promise.reject(p) : { state: p }) } as unknown as Permissions);
  const position = new UserPosition(geolocation, { secure: opts.secure ?? true, permissions, page });
  const seen: GeoState[] = [];
  position.listen((s) => seen.push(s));
  const hide = (hidden: boolean) => {
    page.hidden = hidden;
    page.onchange();
  };
  return { position, asks, watches, cleared, seen, hide, watch: () => [...watches.values()][0] };
}
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('UserPosition', () => {
  it('asks nothing until told to', () => {
    const { position, asks, watches } = setup();
    expect(position.state).toEqual({ status: 'idle' });
    expect(asks).toHaveLength(0);
    expect(watches.size).toBe(0);
  });

  it('follows the device once a first fix is in, without asking for high accuracy', async () => {
    const { position, asks, watches, watch, seen } = setup();
    const done = position.locate();
    expect(watches.size).toBe(0); // not before the fix: a watch would ask for the permission a second time
    asks[0].ok(46.2, 6.1, 15);
    expect(await done).toEqual({ status: 'located', position: { lat: 46.2, lon: 6.1 }, accuracy: 15 });
    expect(watches.size).toBe(1);
    expect(watch().options?.enableHighAccuracy).toBe(false);
    watch().ok(46.21, 6.11, 30);
    expect(position.state).toEqual({ status: 'located', position: { lat: 46.21, lon: 6.11 }, accuracy: 30 });
    expect(seen.map((s) => s.status)).toEqual(['locating', 'located', 'located']);
  });

  it('answers at once, without asking the browser again, while it follows the device', async () => {
    const { position, asks, seen } = setup();
    void position.locate();
    asks[0].ok(46.2, 6.1);
    await settle();
    const n = seen.length;
    expect(await position.locate()).toMatchObject({ status: 'located', position: { lat: 46.2, lon: 6.1 } });
    expect(asks).toHaveLength(1);
    expect(seen).toHaveLength(n + 1); // said again, for whoever asked
  });

  it('stops following while the page is hidden, and resumes when it shows again', async () => {
    const { position, asks, watches, cleared, hide } = setup();
    void position.locate();
    asks[0].ok(46.2, 6.1);
    await settle();
    hide(true);
    expect(watches.size).toBe(0);
    expect(cleared).toEqual([1]);
    expect(position.state.status).toBe('located'); // the last fix stays on the map
    hide(false);
    expect(watches.size).toBe(1);
    hide(false);
    expect(watches.size).toBe(1); // one watch, however often the page says it is visible
  });

  it('does not follow a position it never had', () => {
    const { watches, hide } = setup();
    hide(true);
    hide(false);
    expect(watches.size).toBe(0);
  });

  it('waits for the page to show before it follows, when the fix came while hidden', async () => {
    const { position, asks, watches, hide } = setup({ hidden: true });
    void position.locate();
    asks[0].ok(46.2, 6.1);
    await settle();
    expect(watches.size).toBe(0);
    hide(false);
    expect(watches.size).toBe(1);
  });

  it('gives the position up when the permission is taken back, and keeps it through a lost signal', async () => {
    const { position, asks, watches, watch } = setup();
    void position.locate();
    asks[0].ok(46.2, 6.1);
    await settle();
    watch().fail(2);
    watch().fail(3);
    expect(position.state.status).toBe('located');
    watch().fail(1);
    expect(position.state).toEqual({ status: 'denied' });
    expect(watches.size).toBe(0);
    // and can be asked again
    void position.locate();
    expect(asks).toHaveLength(2);
  });

  it('reports why there is no position, and follows nothing', async () => {
    const { position, asks, watches } = setup();
    const done = position.locate();
    asks[0].fail(1);
    expect((await done).status).toBe('denied');
    expect(watches.size).toBe(0);
    expect((await setup({ secure: false }).position.locate()).status).toBe('insecure');
  });

  it('asks without a prompt only when the permission is already granted', async () => {
    const granted = setup({ permission: 'granted' });
    void granted.position.locateIfGranted();
    await settle();
    expect(granted.asks).toHaveLength(1);

    for (const permission of ['prompt', 'denied', null, new TypeError('not supported')]) {
      const s = setup({ permission });
      expect(await s.position.locateIfGranted()).toEqual({ status: 'idle' });
      expect(s.asks).toHaveLength(0);
      expect(s.seen).toHaveLength(0);
    }
  });

  it('stops everything when destroyed', async () => {
    const { position, asks, watches, hide, seen } = setup();
    void position.locate();
    asks[0].ok(46.2, 6.1);
    await settle();
    position.destroy();
    expect(watches.size).toBe(0);
    const n = seen.length;
    hide(false);
    expect(watches.size).toBe(0);
    expect(seen).toHaveLength(n);
  });
});

describe('inArea', () => {
  it('holds Switzerland and its neighbours, and nothing far away', () => {
    expect(inArea({ lat: 46.2, lon: 6.14 })).toBe(true); // Genève
    expect(inArea({ lat: 47.55, lon: 9.7 })).toBe(true); // Bregenz
    expect(inArea({ lat: 48.86, lon: 2.35 })).toBe(false); // Paris
    expect(inArea({ lat: 40.7, lon: -74 })).toBe(false);
  });
});

describe('accuracyRing', () => {
  it('is a closed ring of the given radius around the position', () => {
    const at = { lat: 46.2, lon: 6.14 };
    const ring = accuracyRing(at, 100);
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    expect(ring.length).toBeGreaterThan(24);
    for (const [lon, lat] of ring) {
      const north = (lat - at.lat) * M_PER_DEG_LAT;
      const east = (lon - at.lon) * M_PER_DEG_LAT * Math.cos((at.lat * Math.PI) / 180);
      expect(Math.hypot(north, east)).toBeCloseTo(100, 3);
    }
  });
});

describe('the locate button', () => {
  it('has one of four looks', () => {
    expect(locateState('idle')).toBe('off');
    expect(locateState('locating')).toBe('locating');
    expect(locateState('located')).toBe('on');
    for (const s of ['denied', 'blocked', 'insecure', 'unavailable', 'failed'] as const) expect(locateState(s)).toBe('error');
  });
  it('says what a click does, or why there is no position', () => {
    expect(LOCATE_LABEL.idle).toBe('Go to my position');
    expect(LOCATE_LABEL.located).toBe('Go to my position');
    expect(LOCATE_LABEL.insecure).toBe('Browsers only share your position with pages opened over https or on localhost, and this page is not.');
    expect(LOCATE_LABEL.blocked).toBe("Location is blocked for this site in the browser's settings.");
  });
});
