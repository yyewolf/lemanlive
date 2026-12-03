import { describe, expect, it } from 'vitest';
import { formatHash, parseHash, type Scene } from './hash';

const view = { zoom: 14.5, lat: 46.2101, lon: 6.1426, bearing: -15, pitch: 50 };
const none: Scene = { view: null, trip: null, stop: null, follow: false };

describe('hash', () => {
  it('round-trips a scene', () => {
    const s = { view, trip: 'ch:20261202:.ojp-91-71A.1.TA.236.j26', stop: null, follow: true };
    expect(formatHash(s)).toBe('#map=14.50/46.2101/6.1426/-15/50&trip=ch%3A20261202%3A.ojp-91-71A.1.TA.236.j26&follow=1');
    expect(parseHash(formatHash(s))).toEqual(s);
  });

  it('formats rounding and omits what is absent', () => {
    expect(formatHash({ view: { zoom: 11.504, lat: 46.21014, lon: 6.14266, bearing: -14.6, pitch: 49.5 }, trip: null, stop: null, follow: false })).toBe(
      '#map=11.50/46.2101/6.1427/-15/50',
    );
    expect(formatHash({ view: { ...view, bearing: -0.2, lat: -0.00001 }, trip: null, stop: null, follow: false })).toBe('#map=14.50/0.0000/6.1426/0/50');
    expect(formatHash({ view: null, trip: 'a', stop: null, follow: false })).toBe('#trip=a');
    expect(formatHash(none)).toBe('');
    expect(formatHash({ view: null, trip: null, stop: null, follow: true })).toBe('');
  });

  it('encodes ids with colons, slashes, spaces and ampersands, and decodes them back', () => {
    const trip = 'ch:2026/12 02:a&b=c#d?e%f';
    const h = formatHash({ view: null, trip, stop: null, follow: false });
    expect(h).toBe('#trip=ch%3A2026%2F12%2002%3Aa%26b%3Dc%23d%3Fe%25f');
    expect(parseHash(h).trip).toBe(trip);
  });

  it('reads a view without the leading #, in any order, ignoring unknown parts', () => {
    expect(parseHash('trip=x&map=13/46.2/6.15/0/0&foo=bar')).toEqual({
      view: { zoom: 13, lat: 46.2, lon: 6.15, bearing: 0, pitch: 0 },
      trip: 'x',
      stop: null,
      follow: false,
    });
  });

  it('ignores garbage', () => {
    expect(parseHash('')).toEqual(none);
    expect(parseHash('#')).toEqual(none);
    expect(parseHash('#map=abc/1/2&trip=')).toEqual(none);
    expect(parseHash('#&&=&trip')).toEqual(none);
  });

  it.each([
    ['too few parts', '#map=13/46/6/0'],
    ['extra part', '#map=13/46/6/0/0/9'],
    ['NaN', '#map=NaN/46/6/0/0'],
    ['Infinity', '#map=13/Infinity/6/0/0'],
    ['empty part', '#map=13//6/0/0'],
    ['exponent', '#map=1e1/46/6/0/0'],
    ['hex', '#map=0x0d/46/6/0/0'],
    ['spaces', '#map=13/ 46/6/0/0'],
    ['zoom above the limit', '#map=30/46/6/0/0'],
    ['negative zoom', '#map=-1/46/6/0/0'],
    ['lat above 85', '#map=13/95/6/0/0'],
    ['lat below -85', '#map=13/-85.5/6/0/0'],
    ['lon above 180', '#map=13/46/181/0/0'],
    ['pitch above 60', '#map=13/46/6/0/70'],
    ['negative pitch', '#map=13/46/6/0/-1'],
    ['bearing far out', '#map=13/46/6/720/0'],
  ])('drops the view: %s', (_, h) => {
    expect(parseHash(h).view).toBeNull();
  });

  it('accepts the limits', () => {
    expect(parseHash('#map=22/85/-180/-360/60').view).toEqual({ zoom: 22, lat: 85, lon: -180, bearing: -360, pitch: 60 });
    expect(parseHash('#map=0/-85/180/360/0').view).toEqual({ zoom: 0, lat: -85, lon: 180, bearing: 360, pitch: 0 });
  });

  it('keeps a good trip when the view is bad, and the reverse', () => {
    expect(parseHash('#map=x&trip=a%3Ab')).toEqual({ view: null, trip: 'a:b', stop: null, follow: false });
    expect(parseHash('#map=13/46/6/0/0&trip=%E0%A4%A')).toEqual({ view: { zoom: 13, lat: 46, lon: 6, bearing: 0, pitch: 0 }, trip: null, stop: null, follow: false });
  });

  it('rejects a trip that is empty, malformed, too long or has control characters', () => {
    expect(parseHash('#trip=%ZZ').trip).toBeNull();
    expect(parseHash('#trip=' + 'a'.repeat(301)).trip).toBeNull();
    expect(parseHash('#trip=a'.repeat(1)).trip).toBe('a');
    expect(parseHash('#trip=a%00b').trip).toBeNull();
    expect(parseHash('#trip=a%0Ab').trip).toBeNull();
    expect(parseHash('#trip=.').trip).toBeNull();
    expect(parseHash('#trip=..').trip).toBeNull();
    expect(parseHash('#trip=%2E%2E').trip).toBeNull();
    expect(parseHash('#trip=...').trip).toBe('...');
    expect(parseHash('#trip=..&follow=1').follow).toBe(false);
  });

  it('follow needs a trip and is exactly 1', () => {
    expect(parseHash('#follow=1').follow).toBe(false);
    expect(parseHash('#trip=a&follow=1').follow).toBe(true);
    expect(parseHash('#trip=a&follow=true').follow).toBe(false);
    expect(parseHash('#trip=a&follow=0').follow).toBe(false);
  });

  it('carries the selected stop like a trip', () => {
    const s = { view, trip: null, stop: '8501008', follow: false };
    expect(formatHash(s)).toBe('#map=14.50/46.2101/6.1426/-15/50&stop=8501008');
    expect(parseHash(formatHash(s))).toEqual(s);
    const odd = 'Parentch:1:sloid:87057/a b';
    expect(parseHash(formatHash({ view: null, trip: null, stop: odd, follow: false })).stop).toBe(odd);
  });

  it('a stop never follows, and is checked like a trip', () => {
    expect(formatHash({ view: null, trip: null, stop: 'a', follow: true })).toBe('#stop=a');
    expect(parseHash('#stop=a&follow=1')).toEqual({ view: null, trip: null, stop: 'a', follow: false });
    expect(parseHash('#stop=').stop).toBeNull();
    expect(parseHash('#stop=..').stop).toBeNull();
    expect(parseHash('#stop=a%00').stop).toBeNull();
    expect(parseHash('#stop=' + 'a'.repeat(301)).stop).toBeNull();
  });

  it('a trip and a stop cannot both be selected: the trip wins', () => {
    expect(formatHash({ view: null, trip: 't', stop: 's', follow: false })).toBe('#trip=t');
    expect(parseHash('#stop=s&trip=t')).toEqual({ view: null, trip: 't', stop: null, follow: false });
  });

  it('carries the open route: its destination, and its start only when one is given', () => {
    const to = 'Parentch:1:sloid:1120';
    const s: Scene = { ...none, route: { to, from: { lat: 46.21014, lon: 6.142649 } } };
    expect(formatHash(s)).toBe('#route=Parentch%3A1%3Asloid%3A1120&from=46.21014,6.14265');
    expect(parseHash(formatHash(s)).route).toEqual({ to, from: { lat: 46.21014, lon: 6.14265 } });
    expect(formatHash({ ...none, route: { to: 'a', from: null } })).toBe('#route=a');
    expect(parseHash('#route=a').route).toEqual({ to: 'a', from: null });
    // beside a trip or a stop, after them
    expect(formatHash({ view: null, trip: 't', stop: null, follow: true, route: { to: 'a', from: null } })).toBe('#trip=t&follow=1&route=a');
    expect(parseHash('#stop=s&route=a&from=-1.5,2')).toEqual({ view: null, trip: null, stop: 's', follow: false, route: { to: 'a', from: { lat: -1.5, lon: 2 } } });
  });

  it('a hash without a route has none, and a start without a route means nothing', () => {
    expect(parseHash('#trip=a').route).toBeUndefined();
    expect(parseHash('#from=46.2,6.1').route).toBeUndefined();
    expect(formatHash({ ...none, route: null })).toBe('');
  });

  it('drops an unusable route or start', () => {
    expect(parseHash('#route=').route).toBeUndefined();
    expect(parseHash('#route=..').route).toBeUndefined();
    expect(parseHash('#route=a%00').route).toBeUndefined();
    for (const from of ['x', '46.2', '46.2,6.1,3', '91,6', '46,181', '46.2,', ',6.1', '1e2,6', 'NaN,6']) {
      expect(parseHash(`#route=a&from=${from}`).route).toEqual({ to: 'a', from: null });
    }
  });

  it('a repeated key keeps the first', () => {
    expect(parseHash('#trip=a&trip=b').trip).toBe('a');
  });

  it('is a fixed point: format(parse(format(x))) equals format(x)', () => {
    const cases: [number, number, number, number, number][] = [
      [14.5, -0, -0, -0, -0],
      [21.996, 89.99996, 179.99996, 359.6, 59.6],
      [0.004, -84.99996, -179.99996, -359.6, 0.4],
      [21.9951, -0.00004, 0.00004, -0.4, 59.5],
      [11.5, 46.20005, 6.19995, -14.5, 49.5],
    ];
    for (const [zoom, lat, lon, bearing, pitch] of cases) {
      const once = formatHash({ view: { zoom, lat, lon, bearing, pitch }, trip: null, stop: null, follow: false });
      const back = parseHash(once);
      expect(back.view, once).not.toBeNull();
      expect(formatHash(back), once).toBe(once);
    }
  });
});
