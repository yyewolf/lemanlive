import { describe, expect, it } from 'vitest';
import type { LatLon } from './journey';
import { Route, type RouteLayer, type RouteState } from './journey-route';
import { UserPosition } from './user-position';

const A: LatLon = { lat: 46.21, lon: 6.14 };
const B: LatLon = { lat: 46.2, lon: 6.15 };
const ANN = { id: 'ann', name: 'Annemasse' };
const PLA = { id: 'pla', name: 'Plainpalais' };

type Call = { ok: (lat: number, lon: number) => void; fail: (code: number) => void };

/** A route over a recording layer and a geolocation answered by hand. */
function setup(opts: { secure?: boolean; nameOf?: (id: string) => Promise<string | null> } = {}) {
  const calls: Call[] = [];
  const watch = { moved: (_lat: number, _lon: number) => {} };
  const geolocation = {
    getCurrentPosition(ok: PositionCallback, fail: PositionErrorCallback) {
      calls.push({
        ok: (lat, lon) => ok({ coords: { latitude: lat, longitude: lon, accuracy: 20 } } as GeolocationPosition),
        fail: (code) => fail({ code, PERMISSION_DENIED: 1 } as GeolocationPositionError),
      });
    },
    // the device, followed once a fix is in: `moved` is its next word
    watchPosition(ok: PositionCallback) {
      watch.moved = (lat, lon) => ok({ coords: { latitude: lat, longitude: lon, accuracy: 20 } } as GeolocationPosition);
      return 1;
    },
    clearWatch() {},
  } as unknown as Geolocation;
  const drawn = { here: null as LatLon | null, picking: false };
  const layer: RouteLayer = {
    show: () => {},
    here: (p) => (drawn.here = p),
    picking: (on) => (drawn.picking = on),
    fit: () => {},
    drawn: () => ({ rides: 0, walks: 0, here: drawn.here, layers: false }),
    destroy: () => {},
  };
  const states: (RouteState | null)[] = [];
  const position = new UserPosition(geolocation, { secure: opts.secure ?? true, permissions: null, page: null });
  const route = new Route(layer, (s) => states.push(s), { position, nameOf: opts.nameOf });
  return { route, position, calls, watch, drawn, states, last: () => states[states.length - 1] };
}
/** Lets the promises the Geolocator settles through run. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('Route', () => {
  it('asks the browser when a route is opened with no start known', async () => {
    const { route, calls, drawn, last } = setup();
    route.open(ANN);
    expect(last()).toEqual({ destination: ANN, origin: null, source: null, geo: 'locating', picking: false });
    expect(calls).toHaveLength(1);
    calls[0].ok(A.lat, A.lon);
    await settle();
    expect(last()).toEqual({ destination: ANN, origin: A, source: 'browser', geo: 'located', picking: false });
    expect(drawn.here).toBeNull(); // the user's position has its own dot: the route adds no marker
  });

  it('starts at once from the position the app already follows, and does not move with it', async () => {
    const { route, position, calls, watch, last } = setup();
    void position.locate(); // the app, at boot
    calls[0].ok(A.lat, A.lon);
    await settle();
    route.open(ANN);
    expect(last()).toEqual({ destination: ANN, origin: A, source: 'browser', geo: 'located', picking: false });
    expect(calls).toHaveLength(1);
    const n = last();
    watch.moved(B.lat, B.lon); // the dot moves; a planned route is not planned again under the reader
    expect(last()).toBe(n);
    route.close();
    route.open(PLA);
    expect(last()).toMatchObject({ origin: B, source: 'browser' }); // the next one starts where the user is now
  });

  it('keeps a start chosen on the map over the known position, until the user asks for their position', async () => {
    const { route, position, calls, drawn, last } = setup();
    void position.locate();
    calls[0].ok(A.lat, A.lon);
    await settle();
    route.open(ANN);
    route.pick();
    route.takeClick(B);
    route.close();
    route.open(PLA);
    expect(last()).toMatchObject({ origin: B, source: 'chosen' });
    expect(drawn.here).toEqual(B);
    route.locate(); // "Find my position"
    expect(last()).toMatchObject({ origin: A, source: 'browser', geo: 'located' });
    expect(drawn.here).toBeNull();
    expect(calls).toHaveLength(1); // known already: the browser is not asked again
    route.close();
    route.open(ANN);
    expect(last()).toMatchObject({ origin: A, source: 'browser' });
  });

  it('starts from a given point without asking', () => {
    const { route, calls, drawn, last } = setup();
    route.open(ANN, A);
    expect(last()).toMatchObject({ origin: A, source: 'chosen', geo: 'idle' });
    expect(drawn.here).toEqual(A);
    expect(calls).toHaveLength(0);
  });

  it('takes the next map click as the start once asked to, and only then', () => {
    const { route, drawn, last } = setup();
    expect(route.takeClick(A)).toBe(false); // no route
    route.open(ANN, A);
    expect(route.takeClick(B)).toBe(false); // not choosing: the click is the map's
    route.pick();
    expect(last()).toMatchObject({ picking: true, origin: A });
    expect(drawn.picking).toBe(true);
    expect(route.takeClick(B)).toBe(true);
    expect(last()).toEqual({ destination: ANN, origin: B, source: 'chosen', geo: 'idle', picking: false });
    expect(drawn).toEqual({ here: B, picking: false });
    expect(route.takeClick(A)).toBe(false); // one click only
  });

  it('cancels choosing and keeps the start it had', () => {
    const { route, drawn, last } = setup();
    route.open(ANN, A);
    route.pick();
    route.cancelPick();
    expect(last()).toMatchObject({ picking: false, origin: A, source: 'chosen' });
    expect(drawn.picking).toBe(false);
    expect(route.takeClick(B)).toBe(false);
  });

  it('lets the start be chosen while the browser is still asked, and then ignores its late answer', async () => {
    const { route, calls, last } = setup();
    route.open(ANN);
    route.pick();
    expect(last()).toMatchObject({ picking: true, geo: 'locating' });
    route.takeClick(B);
    expect(last()).toMatchObject({ origin: B, source: 'chosen', geo: 'idle', picking: false });
    calls[0].ok(A.lat, A.lon);
    await settle();
    expect(last()).toMatchObject({ origin: B, source: 'chosen' });
  });

  it('takes the browser\'s answer while the user is still choosing, and the click after it', async () => {
    const { route, calls, last } = setup();
    route.open(ANN);
    route.pick();
    calls[0].ok(A.lat, A.lon);
    await settle();
    expect(last()).toMatchObject({ origin: A, source: 'browser', picking: true });
    expect(route.takeClick(B)).toBe(true);
    expect(last()).toMatchObject({ origin: B, source: 'chosen', picking: false });
  });

  it('shows why the browser gave no position, and still takes a chosen start', async () => {
    const { route, calls, last } = setup();
    route.open(ANN);
    calls[0].fail(1);
    await settle();
    expect(last()).toMatchObject({ origin: null, geo: 'denied' });
    route.pick();
    route.takeClick(B);
    expect(last()).toMatchObject({ origin: B, source: 'chosen', geo: 'idle' });
  });

  it('does not ask on a page that is not secure', () => {
    const { route, calls, last } = setup({ secure: false });
    route.open(ANN);
    expect(last()).toMatchObject({ origin: null, geo: 'insecure' });
    expect(calls).toHaveLength(0);
  });

  it('remembers the last start for the next route, chosen or located', async () => {
    const { route, calls, last } = setup();
    route.open(ANN);
    calls[0].ok(A.lat, A.lon);
    await settle();
    route.close();
    expect(last()).toBeNull();
    route.open(PLA);
    expect(last()).toEqual({ destination: PLA, origin: A, source: 'browser', geo: 'located', picking: false });
    expect(calls).toHaveLength(1); // not asked again

    route.pick();
    route.takeClick(B);
    route.close();
    route.open(ANN);
    expect(last()).toMatchObject({ origin: B, source: 'chosen' });
  });

  it('asks the browser again on request and keeps the start when that fails', async () => {
    const { route, calls, last } = setup();
    route.open(ANN, B);
    route.locate();
    expect(last()).toMatchObject({ origin: B, geo: 'locating' });
    calls[0].fail(2);
    await settle();
    calls[1].fail(3);
    await settle();
    expect(last()).toMatchObject({ origin: B, source: 'chosen', geo: 'failed' });
    route.locate();
    calls[2].ok(A.lat, A.lon);
    await settle();
    expect(last()).toMatchObject({ origin: A, source: 'browser', geo: 'located' });
  });

  it('says it is locating again when asked a second time during one request', () => {
    const { route, calls, last } = setup();
    route.open(ANN);
    route.pick();
    route.takeClick(B);
    expect(last()).toMatchObject({ geo: 'idle' });
    route.locate(); // the first request is still unanswered (Firefox waits on its prompt for ever)
    expect(last()).toMatchObject({ geo: 'locating' });
    expect(calls).toHaveLength(1);
  });

  it('links to the destination, with the start only when the user chose it', async () => {
    const { route, calls } = setup();
    expect(route.link()).toBeNull();
    route.open(ANN);
    expect(route.link()).toEqual({ to: 'ann', from: null });
    calls[0].ok(A.lat, A.lon);
    await settle();
    expect(route.link()).toEqual({ to: 'ann', from: null }); // where the browser found the user stays out of the URL
    route.pick();
    route.takeClick(B);
    expect(route.link()).toEqual({ to: 'ann', from: B });
    route.close();
    expect(route.link()).toBeNull();
  });

  it('restores a linked route with its start, fetching the name, and never asks the browser', async () => {
    const { route, calls, last } = setup({ nameOf: async (id) => (id === 'ann' ? 'Annemasse' : null) });
    route.restore('ann', B);
    expect(last()).toEqual({ destination: { id: 'ann', name: '' }, origin: B, source: 'chosen', geo: 'idle', picking: false });
    await settle();
    expect(last()).toMatchObject({ destination: ANN, origin: B });
    expect(calls).toHaveLength(0);
  });

  it('restores a link without a start as a route waiting for one', async () => {
    const { route, calls, last } = setup({ nameOf: async () => 'Annemasse' });
    route.restore('ann', null);
    await settle();
    expect(last()).toEqual({ destination: ANN, origin: null, source: null, geo: 'idle', picking: false });
    expect(calls).toHaveLength(0);
  });

  it('closes a restored route whose stop does not exist', async () => {
    const { route, last } = setup({ nameOf: async () => null });
    route.restore('gone', B);
    await settle();
    expect(last()).toBeNull();
  });

  it('keeps the name it could not fetch empty rather than failing', async () => {
    const { route, last } = setup({ nameOf: () => Promise.reject(new Error('offline')) });
    route.restore('ann', B);
    await settle();
    expect(last()).toMatchObject({ destination: { id: 'ann', name: '' }, origin: B });
  });

  it('leaves an open route alone when the link names the same one', async () => {
    let asked = 0;
    const { route, states } = setup({ nameOf: async () => (asked++, 'x') });
    route.open(ANN, A);
    const n = states.length;
    route.restore('ann', null);
    route.restore('ann', A);
    expect(states).toHaveLength(n);
    expect(asked).toBe(0);
    route.restore('ann', B); // an edited start
    expect(states[states.length - 1]).toMatchObject({ destination: ANN, origin: B, source: 'chosen' });
    route.restore('pla', null); // another stop: the remembered start serves
    await settle();
    expect(states[states.length - 1]).toMatchObject({ destination: { id: 'pla', name: 'x' }, origin: B });
  });

  it('a name that arrives after the route changed is dropped', async () => {
    let answer: (n: string) => void = () => {};
    const { route, last } = setup({ nameOf: () => new Promise((r) => (answer = r)) });
    route.restore('ann', B);
    route.open(PLA, A);
    answer('Annemasse');
    await settle();
    expect(last()).toMatchObject({ destination: PLA });
  });
});
