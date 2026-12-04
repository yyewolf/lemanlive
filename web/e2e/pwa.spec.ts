import { expect, test, type Page } from '@playwright/test';
import { startFixtureServer, STYLE, flat } from './fixture';

// The e2e bundle is a production build with the debug hook (VITE_DEBUG=1 only adds the hook), so import.meta.env.PROD is true
// and the service worker registers here.
test.use({ serviceWorkers: 'allow' });

let baseURL = '';
let stop = () => {};
test.beforeAll(async () => ({ baseURL, stop } = await startFixtureServer()));
test.afterAll(() => stop());
test.beforeEach(async ({ context }) => {
  // context.route, not page.route: only it also catches the requests the worker itself makes
  await context.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ json: STYLE }));
  await flat(context);
});

const cacheKeys = (page: Page) =>
  page.evaluate(async () => {
    const o: Record<string, string[]> = {};
    for (const n of await caches.keys()) o[n] = (await (await caches.open(n)).keys()).map((r) => r.url);
    return o;
  });

/** Loads the app and waits until the worker is active and controls the page (a reload after the first activation). */
async function controlled(page: Page): Promise<void> {
  await page.goto(`${baseURL}/?debug=1`);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
}

test('the manifest is served with its type and required fields, and every icon answers as a PNG', async ({ request }) => {
  const res = await request.get(`${baseURL}/manifest.webmanifest`);
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toBe('application/manifest+json');
  expect(res.headers()['cache-control']).toBe('no-cache');
  const m = await res.json();
  expect(m).toMatchObject({
    name: 'LemanLive',
    short_name: 'LemanLive',
    description: 'Live map of Swiss and French public transport',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#0c0f16',
    theme_color: '#0c0f16',
  });
  expect(m.icons.map((i: { sizes: string; purpose?: string }) => `${i.sizes}${i.purpose ? ' ' + i.purpose : ''}`)).toEqual(['192x192', '512x512', '512x512 maskable']);
  for (const icon of [...m.icons.map((i: { src: string }) => i.src), '/apple-touch-icon.png']) {
    const r = await request.get(baseURL + icon);
    expect(r.status(), icon).toBe(200);
    expect(r.headers()['content-type'], icon).toBe('image/png');
  }
});

test('the worker is served unhashed with no-cache and takes control of the page', async ({ page, request }) => {
  const sw = await request.get(`${baseURL}/sw.js`);
  expect(sw.headers()['cache-control']).toBe('no-cache');
  await controlled(page);
  const script = await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.active?.scriptURL);
  expect(script).toBe(`${baseURL}/sw.js`);
});

// The page's clock is faked so the 60 s of silence pass at once, through the app's own timers (no debug hook).
test('offline, a reload still opens the app on the map already seen, and reads reconnecting, with no page error', async ({ page, context }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.clock.install();
  await controlled(page);
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible();
  // the style the map was drawn from is in the worker's cache, so it is there offline
  await expect.poll(async () => (await cacheKeys(page))['ll-style'] ?? []).toContain('https://tiles.openfreemap.org/styles/dark');

  const styleResponses: { status: number; viaWorker: boolean }[] = [];
  page.on('response', (r) => {
    if (r.url().startsWith('https://tiles.openfreemap.org/styles/')) styleResponses.push({ status: r.status(), viaWorker: r.fromServiceWorker() });
  });
  await context.setOffline(true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app > *').first()).toBeVisible();
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible({ timeout: 15_000 });
  expect(styleResponses).toEqual([{ status: 200, viaWorker: true }]);
  // the browser says it is offline: the status reads reconnecting at once, and goes on doing so
  await expect(page.getByRole('button', { name: /^Reconnecting…/ })).toBeVisible();
  await page.clock.fastForward(61_000);
  await expect(page.getByRole('button', { name: /^Reconnecting…/ })).toBeVisible();
  expect(errors).toEqual([]);
});

test('a deep link opens offline as well', async ({ page, context }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.clock.install();
  await controlled(page);
  await context.setOffline(true);
  await page.goto(`${baseURL}/?debug=1#map=11.5/46.2/6.1&trip=ch:20261202:t_rail`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible({ timeout: 15_000 });
  await page.clock.fastForward(61_000);
  await expect(page.getByRole('button', { name: /^Reconnecting…/ })).toBeVisible();
  expect(errors).toEqual([]);
});

test('a new worker drops old shell caches and keeps the style and tile caches', async ({ page }) => {
  // seeded before the app (and so the worker) is ever loaded: /healthz is not the app
  await page.goto(`${baseURL}/healthz`);
  await page.evaluate(async () => {
    for (const [name, url] of [
      ['ll-shell-old', '/index.html'],
      ['ll-tiles', 'https://tiles.openfreemap.org/planet/1/2/3.pbf'],
      ['ll-style', 'https://tiles.openfreemap.org/styles/seeded'],
    ]) await (await caches.open(name)).put(url, new Response('seed'));
  });
  await page.goto(`${baseURL}/?debug=1`);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect.poll(async () => Object.keys(await cacheKeys(page)).filter((n) => n.startsWith('ll-shell-'))).toHaveLength(1);
  const keys = await cacheKeys(page);
  expect(Object.keys(keys)).not.toContain('ll-shell-old');
  expect(keys['ll-tiles']).toEqual(['https://tiles.openfreemap.org/planet/1/2/3.pbf']);
  expect(keys['ll-style']).toContain('https://tiles.openfreemap.org/styles/seeded');
});

test('API calls reach the server every time and never enter a cache', async ({ page }) => {
  await controlled(page);
  let hits = 0;
  // a request the worker answered would never get here: the worker does not call respondWith for /api/
  await page.route('**/api/status', (route) => {
    hits++;
    return route.continue();
  });
  const statuses = await page.evaluate(async () => {
    const a = await fetch('/api/status');
    const b = await fetch('/api/status');
    return [a.status, b.status];
  });
  expect(statuses).toEqual([200, 200]);
  expect(hits).toBe(2);
  const cached = await page.evaluate(async () => {
    const urls: string[] = [];
    for (const name of await caches.keys()) for (const r of await (await caches.open(name)).keys()) urls.push(r.url);
    return urls;
  });
  expect(cached.length).toBeGreaterThan(0); // the shell is there
  expect(cached.filter((u) => new URL(u).pathname.startsWith('/api/'))).toEqual([]);
  expect(cached).toContain(`${baseURL}/index.html`);
});
