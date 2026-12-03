import { expect, test, type Page } from '@playwright/test';
import { snap, startFixtureServer, STYLE } from './fixture';

// The fixture feed on Wednesday 2 December 2026 at 07:50: the S10 leaves "Genève, gare Cornavin" at 08:00 and reaches
// Annemasse at 08:20 with one stop between; the next train there leaves at 23:50. Plainpalais is 1.3 km away, a walk
// that beats the first tram (10:00), and nothing ever leaves it.
let server = { baseURL: '', stop: () => {} };
test.beforeAll(async () => {
  const was = process.env.E2E_FAKE_NOW;
  process.env.E2E_FAKE_NOW = '2026-12-02T07:50:00+01:00';
  try {
    server = await startFixtureServer();
  } finally {
    if (was === undefined) delete process.env.E2E_FAKE_NOW;
    else process.env.E2E_FAKE_NOW = was;
  }
});
test.afterAll(() => server.stop());
test.beforeEach(async ({ page }) => {
  await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ json: STYLE }));
});

const NEAR_CORNAVIN = { lat: 46.2104, lon: 6.1426 }; // about 30 m from the stop
const AT_PLAINPALAIS = { lat: 46.1991, lon: 6.142 };
const ANNEMASSE = { lat: 46.1994, lon: 6.2364 };
const PONT_ROUGE = { lat: 46.1856, lon: 6.1247 };

type Drawn = { rides: number; walks: number; here: { lat: number; lon: number } | null; layers: boolean };
const drawn = (page: Page) => page.evaluate(() => (window as any).__lemanlive.journey() as Drawn);
const route = (page: Page, to: string, from?: { lat: number; lon: number }, name?: string) =>
  page.evaluate(([to, from, name]) => (window as any).__lemanlive.route(to, from, name), [to, from, name] as const);
const journeyPanel = (page: Page, name: string) => page.getByRole('region', { name: `Route to ${name}` });
const tripPanel = (page: Page) => page.getByRole('region').filter({ has: page.getByRole('button', { name: 'Follow' }) });

async function open(page: Page): Promise<void> {
  await page.goto(`${server.baseURL}/?debug=1`);
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible();
  await page.waitForFunction(() => typeof (window as any).__lemanlive?.route === 'function');
}

test('plans a route to a stop, lists its legs and draws it', async ({ page }) => {
  await open(page);
  expect(await drawn(page)).toEqual({ rides: 0, walks: 0, here: null, layers: false });

  await route(page, 'ANN', NEAR_CORNAVIN, 'Annemasse');
  const panel = journeyPanel(page, 'Annemasse');
  await expect(panel).toBeVisible();

  // the earliest arrival and the later departure of the day; the first is shown
  const options = panel.getByRole('group', { name: 'Departures' }).getByRole('button');
  await expect(options).toHaveCount(2);
  await expect(options.nth(0)).toHaveAttribute('aria-pressed', 'true');
  await expect(options.nth(0)).toContainText('07:59 – 08:20');
  await expect(options.nth(0)).toContainText('21 min · Direct');
  await expect(options.nth(1)).toContainText('23:49 – 00:30');

  // walk, ride, arrival
  const rows = panel.getByRole('listitem');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('Walk 1 min');
  await expect(rows.nth(0)).toContainText('30 m to Genève, gare Cornavin');
  const ride = panel.getByRole('button', { name: /^S10 to Annemasse, 08:00 from Genève, gare Cornavin/ });
  await expect(ride).toBeVisible();
  await expect(ride).toContainText('08:20');
  await expect(ride).toContainText('1 stop');
  await expect(rows.nth(2)).toContainText('Arrive Annemasse');
  await expect(rows.nth(2)).toContainText('08:20');

  // the map has the ride, the walk and the "you are here" marker
  await expect.poll(() => drawn(page)).toMatchObject({ rides: 1, walks: 1, layers: true });
  const here = (await drawn(page)).here!;
  expect(here.lat).toBeCloseTo(NEAR_CORNAVIN.lat, 5);
  expect(here.lon).toBeCloseTo(NEAR_CORNAVIN.lon, 5);
  await expect(page.getByRole('img', { name: 'Your position' })).toBeVisible();
  // the camera went to the journey: its ends and the stop its path swings out to (Lancy-Pont-Rouge) are on screen
  const size = page.viewportSize()!;
  const onScreen = async () => {
    for (const p of [NEAR_CORNAVIN, ANNEMASSE, PONT_ROUGE]) {
      const at = await page.evaluate((p) => (window as any).__lemanlive.project(p.lon, p.lat) as { x: number; y: number }, p);
      if (at.x <= 0 || at.x >= size.width || at.y <= 0 || at.y >= size.height) return false;
    }
    return !(await page.evaluate(() => (window as any).__lemanlive.moving() as boolean));
  };
  await expect.poll(onScreen).toBe(true);
  await page.evaluate(() => (window as any).__lemanlive.settled());
  await snap(page, 'cache/screenshots/journey.png');

  // a later departure
  await options.nth(1).click();
  await expect(options.nth(1)).toHaveAttribute('aria-pressed', 'true');
  await expect(rows.nth(2)).toContainText('00:30');
  await expect.poll(() => drawn(page)).toMatchObject({ rides: 1, walks: 1 });
});

test('walks when that is quicker than waiting for the tram', async ({ page }) => {
  await open(page);
  await route(page, 'PLA', NEAR_CORNAVIN, 'Plainpalais');
  const panel = journeyPanel(page, 'Plainpalais');
  await expect(panel.locator('.what')).toHaveText('07:50 – 08:12 · 23 min · On foot');
  const rows = panel.getByRole('listitem');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('Walk 23 min');
  await expect(rows.nth(0)).toContainText('1.3 km to Plainpalais');
  await expect(rows.nth(1)).toContainText('Arrive Plainpalais');
  await expect(panel.getByRole('button', { name: /show this trip/ })).toHaveCount(0);
  await expect.poll(() => drawn(page)).toMatchObject({ rides: 0, walks: 1, layers: true });
});

test('a ride opens its trip over the route, and closing the trip returns to it', async ({ page }) => {
  await open(page);
  await route(page, 'ANN', NEAR_CORNAVIN, 'Annemasse');
  const panel = journeyPanel(page, 'Annemasse');
  await panel.getByRole('button', { name: /^S10 to Annemasse/ }).click();

  await expect(tripPanel(page)).toBeVisible();
  await expect(tripPanel(page).getByRole('heading')).toHaveText('S10');
  await expect(panel).toBeHidden();
  expect(page.url()).toContain('trip=');
  expect(await drawn(page)).toMatchObject({ rides: 1, walks: 1, layers: true }); // the route stays on the map

  await tripPanel(page).getByRole('button', { name: 'Close' }).click();
  await expect(tripPanel(page)).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('group', { name: 'Departures' }).getByRole('button')).toHaveCount(2); // not asked for again

  // Escape closes the route and takes it off the map
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  expect(await drawn(page)).toEqual({ rides: 0, walks: 0, here: null, layers: false });
  await expect(page.getByRole('img', { name: 'Your position' })).toHaveCount(0);
});

test('the route stays drawn over the aerial imagery', async ({ page }) => {
  // a one-pixel image for every imagery tile: the suite stays offline
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  await page.route('https://wmts.geo.admin.ch/**', (r) => r.fulfill({ contentType: 'image/png', body: pixel }));
  await page.route('https://data.geopf.fr/**', (r) => r.fulfill({ contentType: 'image/png', body: pixel }));
  await page.setViewportSize({ width: 360, height: 740 }); // the panel is a bottom sheet here: the Aerial button stays in reach
  await open(page);
  await route(page, 'ANN', NEAR_CORNAVIN, 'Annemasse');
  await expect.poll(() => drawn(page)).toMatchObject({ rides: 1, layers: true });
  const basemap = () => page.evaluate(() => (window as any).__lemanlive.basemap().basemap as string);

  // aerial hides the style's own line layers; the journey's are not among them
  await page.getByRole('button', { name: 'Aerial' }).click();
  await expect.poll(basemap).toBe('aerial');
  await page.evaluate(() => (window as any).__lemanlive.settled());
  expect(await drawn(page)).toMatchObject({ rides: 1, layers: true });

  await page.getByRole('button', { name: 'Aerial' }).click();
  await expect.poll(basemap).toBe('dark');
  await page.evaluate(() => (window as any).__lemanlive.settled());
  expect(await drawn(page)).toMatchObject({ rides: 1, layers: true });
});

test('says when there is no route, no stop nearby, or no such stop', async ({ page }) => {
  await open(page);

  await route(page, 'ANN', AT_PLAINPALAIS, 'Annemasse');
  await expect(journeyPanel(page, 'Annemasse').getByText('No route to Annemasse in the next 24 hours.')).toBeVisible();
  expect(await drawn(page)).toMatchObject({ rides: 0, walks: 0 });

  await route(page, 'ANN', { lat: 47.5, lon: 8.5 }, 'Annemasse');
  await expect(journeyPanel(page, 'Annemasse').getByText('There is no stop within 4 km of your position.')).toBeVisible();

  await route(page, 'NOPE', NEAR_CORNAVIN, 'Nowhere');
  await expect(journeyPanel(page, 'Nowhere').getByText('This stop is not in the timetable any more.')).toBeVisible();

  await journeyPanel(page, 'Nowhere').getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('region', { name: /^Route to/ })).toHaveCount(0);
});

test('offers to try again when the route cannot be loaded', async ({ page }) => {
  await open(page);
  let fail = true;
  await page.route('**/api/journeys*', (r) => (fail ? r.fulfill({ status: 503, json: { status: 503 } }) : r.continue()));
  await route(page, 'ANN', NEAR_CORNAVIN, 'Annemasse');
  const panel = journeyPanel(page, 'Annemasse');
  await expect(panel.getByText('Could not load a route.')).toBeVisible();
  fail = false;
  await panel.getByRole('button', { name: 'Try again' }).click();
  await expect(panel.getByRole('listitem')).toHaveCount(3);
});

test.describe('from the browser position', () => {
  test('asks for it only when a route is asked for, then plans from there', async ({ page, context }) => {
    await context.grantPermissions(['geolocation']);
    await context.setGeolocation({ latitude: NEAR_CORNAVIN.lat, longitude: NEAR_CORNAVIN.lon });
    // count the calls the page makes to the Geolocation API
    await page.addInitScript(() => {
      const w = window as any;
      w.__geoCalls = 0;
      const real = navigator.geolocation.getCurrentPosition.bind(navigator.geolocation);
      navigator.geolocation.getCurrentPosition = (...args: Parameters<Geolocation['getCurrentPosition']>) => {
        w.__geoCalls++;
        real(...args);
      };
    });
    await open(page);
    await page.evaluate(() => (window as any).__lemanlive.settled());
    expect(await page.evaluate(() => (window as any).__geoCalls)).toBe(0);

    await route(page, 'ANN', undefined, 'Annemasse');
    const panel = journeyPanel(page, 'Annemasse');
    await expect(panel.getByRole('listitem')).toHaveCount(3);
    expect(await page.evaluate(() => (window as any).__geoCalls)).toBe(1);
    const here = (await drawn(page)).here!;
    expect(here.lat).toBeCloseTo(NEAR_CORNAVIN.lat, 4);
    expect(here.lon).toBeCloseTo(NEAR_CORNAVIN.lon, 4);
  });

  test('says so when the position is refused, and can ask again', async ({ page, context }) => {
    await context.clearPermissions(); // headless Chromium then refuses without a prompt
    await open(page);
    await route(page, 'ANN', undefined, 'Annemasse');
    const panel = journeyPanel(page, 'Annemasse');
    await expect(panel.getByText('The browser did not share your position.', { exact: false })).toBeVisible();
    expect(await drawn(page)).toMatchObject({ rides: 0, here: null });

    await context.grantPermissions(['geolocation']);
    await context.setGeolocation({ latitude: NEAR_CORNAVIN.lat, longitude: NEAR_CORNAVIN.lon });
    await panel.getByRole('button', { name: 'Find my position' }).click();
    await expect(panel.getByRole('listitem')).toHaveCount(3);
  });
});

test('the route panel is a bottom sheet inside a 360 px screen', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await open(page);
  await route(page, 'ANN', NEAR_CORNAVIN, 'Annemasse');
  const panel = journeyPanel(page, 'Annemasse');
  await expect(panel.getByRole('listitem')).toHaveCount(3);
  const box = (await panel.boundingBox())!;
  expect(box.x).toBe(0);
  expect(box.width).toBe(360);
  expect(box.y + box.height).toBeLessThanOrEqual(740);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await snap(page, 'cache/screenshots/journey-360.png');
});

test('"Route here" in a stop panel plans from the browser position to that stop', async ({ page, context }) => {
  await context.grantPermissions(['geolocation']);
  await context.setGeolocation({ latitude: NEAR_CORNAVIN.lat, longitude: NEAR_CORNAVIN.lon });
  await open(page);
  type Stop = { id: string; lon: number; lat: number };
  const annemasse = () =>
    page.evaluate(() => {
      const l = (window as any).__lemanlive;
      const s = (l.stops() as Stop[]).find((x) => x.id === '8501010');
      return s ? (l.project(s.lon, s.lat) as { x: number; y: number }) : null;
    });
  await expect.poll(annemasse, { timeout: 30_000 }).not.toBeNull();
  await page.evaluate(() => (window as any).__lemanlive.freeze(true));
  await page.evaluate(() => (window as any).__lemanlive.settled());
  const at = (await annemasse())!;
  await page.mouse.click(at.x, at.y);

  const stop = page.getByRole('region', { name: 'Annemasse', exact: true });
  await expect(stop).toHaveAttribute('aria-busy', 'false');
  await stop.getByRole('button', { name: 'Route here' }).click();

  // the route takes the stop panel's place
  const panel = journeyPanel(page, 'Annemasse');
  await expect(panel).toBeVisible();
  await expect(stop).toHaveCount(0);
  await expect(panel.getByRole('listitem')).toHaveCount(3);
  expect((await drawn(page)).rides).toBe(1);
});
