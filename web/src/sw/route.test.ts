import { describe, expect, it } from 'vitest';
import { classify, trimTarget } from './route';

const O = 'https://lemanlive.example';
const pre = new Set(['/index.html', '/assets/app-abc.js', '/manifest.webmanifest']);
const get = (url: string, mode = 'cors') => classify({ method: 'GET', mode, url }, O, pre);

describe('classify', () => {
  it('bypasses non-GET requests, also to a tile host', () => {
    expect(classify({ method: 'POST', mode: 'cors', url: `${O}/x` }, O, pre)).toBe('bypass');
    expect(classify({ method: 'POST', mode: 'cors', url: 'https://tiles.openfreemap.org/planet/1/2/3.pbf' }, O, pre)).toBe('bypass');
  });
  it('bypasses the API paths, also for a navigation', () => {
    for (const p of ['/api/stream', '/api/trips?bbox=1,2,3,4', '/openapi.json', '/docs', '/healthz']) expect(get(O + p)).toBe('bypass');
    expect(get(`${O}/api/status`, 'navigate')).toBe('bypass');
  });
  it('routes same-origin navigations', () => {
    expect(get(`${O}/`, 'navigate')).toBe('navigate');
    expect(get(`${O}/#map=1/2/3&trip=x`, 'navigate')).toBe('navigate');
  });
  it('routes precached same-origin files to the shell', () => {
    expect(get(`${O}/assets/app-abc.js`)).toBe('shell');
    expect(get(`${O}/manifest.webmanifest`)).toBe('shell');
  });
  it('ignores a same-origin path outside the precache that is not a navigation', () => {
    expect(get(`${O}/assets/other.js`)).toBe('ignore');
    expect(get(`${O}/whatever`)).toBe('ignore');
  });
  it('routes tiles', () => {
    for (const ext of ['pbf', 'png', 'jpg', 'webp']) expect(get(`https://tiles.openfreemap.org/planet/20260101/5/16/11.${ext}`)).toBe('tile');
    expect(get('https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissimage/default/current/3857/17/68000/46000.jpeg')).toBe('tile');
    expect(get('https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&TILEMATRIX=17&TILEROW=1&TILECOL=2')).toBe('tile');
    expect(get('https://tiles.mapterhorn.com/12/2117/1449.webp')).toBe('tile'); // the relief's elevation
  });
  it('routes the rest of openfreemap to the style cache', () => {
    expect(get('https://tiles.openfreemap.org/styles/liberty')).toBe('style');
    expect(get('https://tiles.openfreemap.org/planet')).toBe('style');
    expect(get('https://tiles.openfreemap.org/fonts/Noto%20Sans%20Bold/0-255.pbf')).toBe('style');
    expect(get('https://tiles.openfreemap.org/sprites/ofm_f384/ofm.json')).toBe('style');
    expect(get('https://tiles.openfreemap.org/sprites/ofm_f384/ofm@2x.png')).toBe('style');
  });
  it('leaves other hosts alone', () => {
    expect(get('https://example.org/a.png')).toBe('ignore');
  });
});

describe('trimTarget', () => {
  it('deletes nothing up to the maximum', () => {
    expect(trimTarget(2999, 3000, 2700)).toBe(0);
    expect(trimTarget(3000, 3000, 2700)).toBe(0);
  });
  it('deletes down to the floor beyond it', () => {
    expect(trimTarget(3001, 3000, 2700)).toBe(301);
  });
});
