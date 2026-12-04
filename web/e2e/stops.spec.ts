import { expect, test, type Page } from '@playwright/test';
import { snap, startFixtureServer, STYLE, flat } from './fixture';

// The fixture feed on Wednesday 2 December 08:10: three rail stations (Cornavin also has a tram), one tram stop
// (Plainpalais), and three trams leaving Cornavin from 10:00.
let server = { baseURL: '', stop: () => {} };
test.beforeAll(async () => {
  server = await startFixtureServer();
});
test.afterAll(() => server.stop());
test.beforeEach(async ({ page }) => {
  await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ json: STYLE }));
  await flat(page);
});

type Drawn = { id: string; name: string; lon: number; lat: number; named: boolean };
const CORNAVIN = '8501008';
const ANNEMASSE = '8501010';

const hook = (page: Page) => ({
  stops: () => page.evaluate(() => (window as any).__lemanlive.stops() as Drawn[]),
  names: async () => (await page.evaluate(() => (window as any).__lemanlive.stops() as Drawn[])).map((s) => s.name).sort(),
  setZoom: (z: number) => page.evaluate((zoom) => (window as any).__lemanlive.setZoom(zoom), z),
  settled: () => page.evaluate(() => (window as any).__lemanlive.settled()),
  /** Stops the vehicles' clock and waits for a drawn frame, so nothing moves under the pointer. */
  still: async () => {
    await page.evaluate(() => (window as any).__lemanlive.freeze(true));
    await page.evaluate(() => (window as any).__lemanlive.settled());
  },
  /** Where a drawn stop is on screen. */
  point: (id: string) =>
    page.evaluate((i) => {
      const l = (window as any).__lemanlive;
      const s = (l.stops() as Drawn[]).find((x) => x.id === i);
      return s ? (l.project(s.lon, s.lat) as { x: number; y: number }) : null;
    }, id),
});
const tripPanel = (page: Page) => page.getByRole('region').filter({ has: page.getByRole('button', { name: 'Follow' }) });
const stopPanel = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
const animated = (loc: import('@playwright/test').Locator) => loc.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));

const ALL = ['Annemasse', 'Genève, gare Cornavin', 'Lancy-Pont-Rouge', 'Plainpalais'];
const RAIL = ['Annemasse', 'Genève, gare Cornavin', 'Lancy-Pont-Rouge'];

test('stops are drawn as the map zooms in: rail stations first, then the tram stop, names after markers', async ({ page }) => {
  const l = hook(page);
  await page.goto(`${server.baseURL}/?debug=1`);
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible();
  // zoom 11.5: rail stations and the tram stop
  await expect.poll(l.names, { timeout: 30_000 }).toEqual(ALL);
  const named = (await l.stops()).filter((s) => s.named).map((s) => s.name).sort();
  expect(named).toEqual(RAIL); // the tram stop's name comes later
  await snap(page, 'cache/screenshots/stops-zoom-11.png');

  await l.setZoom(9.5);
  await expect.poll(l.names).toEqual(RAIL);
  await expect.poll(async () => (await l.stops()).some((s) => s.named)).toBe(false); // markers only below zoom 10
  await l.setZoom(7);
  await expect.poll(l.names).toEqual([]);

  // closer in, over Cornavin and Plainpalais: the tram stop has its name too
  await page.evaluate(() => (window as any).__lemanlive.camera({ lon: 6.1422, lat: 46.2046, zoom: 14 }));
  await expect.poll(async () => (await l.stops()).filter((s) => s.named).map((s) => s.name).sort()).toEqual(['Genève, gare Cornavin', 'Plainpalais']);
  await l.settled();
  await snap(page, 'cache/screenshots/stops-zoom-14.png');
});

test('clicking a stop opens its departures; a departure opens its trip, and the trip leads back to a stop', async ({ page }) => {
  const l = hook(page);
  await page.goto(`${server.baseURL}/?debug=1`);
  await expect.poll(l.names, { timeout: 30_000 }).toEqual(ALL);
  await l.still();
  const at = await l.point(CORNAVIN);
  expect(at).not.toBeNull();
  await page.mouse.click(at!.x, at!.y);

  const panel = stopPanel(page, 'Genève, gare Cornavin');
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('heading', { name: 'Genève, gare Cornavin' })).toBeFocused();
  await expect(panel).toHaveAttribute('aria-busy', 'false');
  await expect(panel.getByRole('status')).toHaveText('Genève, gare Cornavin departures loaded');
  await expect(panel.getByText('Train, tram', { exact: true })).toBeVisible();
  await expect(tripPanel(page)).toHaveCount(0);
  expect(new URL(page.url()).hash).toContain(`stop=${CORNAVIN}`);
  expect(new URL(page.url()).hash).not.toContain('trip=');

  // the three trams, each a button: line, destination, platform, time
  const deps = panel.getByRole('listitem').getByRole('button');
  await expect(deps).toHaveCount(3);
  await expect(deps.first()).toHaveText(/T 12\s*to\s*Plainpalais\s*platform\s*Pl\.\s*3\s*10:00/);
  await expect(deps.nth(2)).toContainText('10:20');
  await animated(panel);
  await snap(page, 'cache/screenshots/stop-panel-desktop.png');

  // a departure selects that trip: the stop panel gives way to the trip panel
  await deps.first().click();
  const trip = tripPanel(page);
  await expect(trip).toBeVisible();
  await expect(trip.getByRole('heading', { name: 'T 12' })).toBeVisible();
  await expect(panel).toHaveCount(0);
  await expect.poll(() => new URL(page.url()).hash).toContain('trip=ch%3A20261202%3At_tram_freq%230');
  expect(new URL(page.url()).hash).not.toContain('stop=');

  // and a stop of the trip's list opens that stop
  await trip.getByRole('button', { name: 'Plainpalais' }).click();
  const second = stopPanel(page, 'Plainpalais');
  await expect(second).toBeVisible();
  await expect(trip).toHaveCount(0);
  await expect(second.getByText('No departures in the next four hours.')).toBeVisible(); // the tram ends there
  await expect.poll(() => new URL(page.url()).hash).toContain('stop=PLA');

  await page.keyboard.press('Escape');
  await expect(second).toHaveCount(0);
  await expect.poll(() => new URL(page.url()).hash).not.toContain('stop=');
  await expect(page.getByRole('region', { name: /^Map of/ })).toBeFocused();
});

test('a click on empty map closes the stop panel', async ({ page }) => {
  const l = hook(page);
  await page.goto(`${server.baseURL}/?debug=1`);
  await expect.poll(l.names, { timeout: 30_000 }).toEqual(ALL);
  await l.still();
  const at = (await l.point(ANNEMASSE))!;
  await page.mouse.click(at.x, at.y);
  await expect(stopPanel(page, 'Annemasse')).toBeVisible();
  await page.mouse.click(at.x, at.y - 80); // nothing there
  await expect(stopPanel(page, 'Annemasse')).toHaveCount(0);
});

test('a vehicle wins over the stop under it', async ({ page }) => {
  const l = hook(page);
  await page.goto(`${server.baseURL}/?debug=1`);
  await expect.poll(l.names, { timeout: 30_000 }).toEqual(ALL);
  // a bus standing on the Annemasse stop
  await page.evaluate(() =>
    (window as any).__lemanlive.inject({ id: 'syn-bus', mode: 'bus', category: 'B', line: '3', path: [[6.2364, 46.1994], [6.2464, 46.1994]], mid: 0 }),
  );
  await expect.poll(() => page.evaluate(() => ((window as any).__lemanlive.vehicles() as { id: string }[]).some((v) => v.id === 'syn-bus'))).toBe(true);
  await l.still();
  const at = (await l.point(ANNEMASSE))!;
  await page.mouse.click(at.x, at.y);
  await expect(tripPanel(page)).toBeVisible(); // the bus (it has no trip behind it, the panel says so)
  await expect(stopPanel(page, 'Annemasse')).toHaveCount(0);
  expect(new URL(page.url()).hash).not.toContain('stop=');
});

test('a link opens its stop without taking focus; an unknown stop says so', async ({ page }) => {
  await page.goto(`${server.baseURL}/?debug=1#map=13.00/46.2102/6.1424/0/0&stop=${CORNAVIN}`);
  const panel = stopPanel(page, 'Genève, gare Cornavin');
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByRole('listitem')).toHaveCount(3);
  await expect(panel.getByRole('heading', { level: 2 })).not.toBeFocused();
  expect(new URL(page.url()).hash).toContain(`stop=${CORNAVIN}`);

  await page.goto(`${server.baseURL}/?debug=1#map=13.00/46.2102/6.1424/0/0&stop=nowhere`);
  await page.reload();
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible();
  const gone = page.getByRole('region').filter({ has: page.getByRole('button', { name: 'Close' }) });
  await expect(gone.getByText('This stop is not in the timetable.')).toBeVisible({ timeout: 30_000 });
  await gone.getByRole('button', { name: 'Close' }).click();
  await expect.poll(() => new URL(page.url()).hash).not.toContain('stop=');
});

test('on a phone the stop panel is a bottom sheet inside the screen', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(`${server.baseURL}/?debug=1#map=13.00/46.2102/6.1424/0/0&stop=${CORNAVIN}`);
  const panel = stopPanel(page, 'Genève, gare Cornavin');
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByRole('listitem')).toHaveCount(3);
  await animated(panel);
  const box = (await panel.boundingBox())!;
  expect(box.x).toBe(0);
  expect(box.width).toBe(360);
  expect(box.y).toBeGreaterThan(740 / 3);
  expect(box.y + box.height).toBeLessThanOrEqual(740);
  await snap(page, 'cache/screenshots/stop-panel-phone.png');
});

test('the board is judged by the server clock, also before this device knows it', async ({ page }) => {
  // no trips answer and no stream: the app never learns how far its clock is from the server's (the fixture's day is
  // not today), and the departures must still not count as already gone
  await page.route('**/api/trips?*', (route) => route.abort());
  await page.route('**/api/stream?*', (route) => route.abort());
  await page.goto(`${server.baseURL}/?debug=1#map=13.00/46.2102/6.1424/0/0&stop=${CORNAVIN}`);
  const panel = stopPanel(page, 'Genève, gare Cornavin');
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByRole('listitem')).toHaveCount(3);
});

test('clicking anywhere on a stop name opens the stop, not only its marker', async ({ page }) => {
  const l = hook(page);
  await page.goto(`${server.baseURL}/?debug=1`);
  await page.evaluate(() => (window as any).__lemanlive.camera({ lon: 6.1422, lat: 46.2046, zoom: 14 }));
  await expect.poll(async () => (await l.stops()).find((s) => s.id === CORNAVIN)?.named, { timeout: 30_000 }).toBe(true);
  await l.still();
  const s = (await l.stops()).find((x) => x.id === CORNAVIN)!;
  const marker = (await l.point(CORNAVIN))!;
  // the far end of the name: well beyond the pick radius around the marker
  const at = { x: s.box!.x1 - 3, y: (s.box!.y0 + s.box!.y1) / 2 };
  expect(Math.hypot(at.x - marker.x, at.y - marker.y)).toBeGreaterThan(60);
  await page.mouse.click(at.x, at.y);
  await expect(stopPanel(page, 'Genève, gare Cornavin')).toBeVisible();
});
