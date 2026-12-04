import { expect, test, type Page } from '@playwright/test';
import { snap, startFixtureServer, STYLE, flat } from './fixture';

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
  await flat(page);
});

const NEAR_CORNAVIN = { lat: 46.2104, lon: 6.1426 }; // about 30 m from the stop
const AT_PLAINPALAIS = { lat: 46.1991, lon: 6.142 };
const ANNEMASSE = { lat: 46.1994, lon: 6.2364 };
const PONT_ROUGE = { lat: 46.1856, lon: 6.1247 };
const LINK = '#map=11.50/46.2000/6.1900/-15/50'; // the default view, as a link

type Drawn = { rides: number; walks: number; here: { lat: number; lon: number } | null; layers: boolean };
const drawn = (page: Page) => page.evaluate(() => (window as any).__lemanlive.journey() as Drawn);
const route = (page: Page, to: string, from?: { lat: number; lon: number }, name?: string) =>
  page.evaluate(([to, from, name]) => (window as any).__lemanlive.route(to, from, name), [to, from, name] as const);
const journeyPanel = (page: Page, name: string) => page.getByRole('region', { name: `Route to ${name}` });
const tripPanel = (page: Page) => page.getByRole('region').filter({ has: page.getByRole('button', { name: 'Follow' }) });

/** `hash` makes it a link: opened plainly the app asks for the position and, when it gets one, goes there. */
async function open(page: Page, hash = ''): Promise<void> {
  await page.goto(`${server.baseURL}/?debug=1${hash}`);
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
  // it arrives after midnight: marked for the eye and named for a screen reader; the one that does not has no mark
  await expect(options.nth(1).locator('.later')).toHaveText('+1, next day');
  await expect(options.nth(1)).toHaveAccessibleName(/23:49 – 00:30\s*, next day/);
  await expect(options.nth(0).locator('.later')).toHaveCount(0);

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
  await expect(page.getByRole('img', { name: 'Start of the route' })).toBeVisible(); // a given point, not the browser's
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
  await expect(rows.nth(2).locator('.later')).toHaveText('+1, next day');
  // the ride leaves before midnight and arrives after it: one mark, on the arrival
  await expect(rows.nth(1).locator('.later')).toHaveCount(1);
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
  await expect(journeyPanel(page, 'Annemasse').getByText('There is no stop within 4 km of the point you chose.')).toBeVisible();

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
  test('a link does not ask for it until a route is asked for, then plans from there', async ({ page, context }) => {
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
      // the Permissions API cannot say "granted" here: the app must then not ask on its own
      navigator.permissions.query = () => Promise.reject(new TypeError('not supported'));
    });
    await open(page, LINK);
    await page.evaluate(() => (window as any).__lemanlive.settled());
    expect(await page.evaluate(() => (window as any).__geoCalls)).toBe(0);

    await route(page, 'ANN', undefined, 'Annemasse');
    const panel = journeyPanel(page, 'Annemasse');
    await expect(panel.getByRole('listitem')).toHaveCount(3);
    expect(await page.evaluate(() => (window as any).__geoCalls)).toBe(1);
    // the start is the user's position: its dot marks it, and the route adds no marker of its own
    expect((await drawn(page)).here).toBeNull();
    const here = (await page.evaluate(() => (window as any).__lemanlive.position() as { here: { lat: number; lon: number } })).here;
    expect(here.lat).toBeCloseTo(NEAR_CORNAVIN.lat, 4);
    expect(here.lon).toBeCloseTo(NEAR_CORNAVIN.lon, 4);
    await expect(page.getByRole('img', { name: 'Your position' })).toBeVisible();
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
  await open(page, LINK); // a link: the map stays on the view that shows Annemasse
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

// ---- where the route starts ----

/** Counts the page's calls to the Geolocation API in `window.__geoCalls`, and answers them as `answer` says: 'coarse'
 *  fails every precise request and answers the others, 'never' fails them all (with "position unavailable"). */
async function stubGeolocation(page: Page, answer: 'coarse' | 'never'): Promise<void> {
  await page.addInitScript(
    ([answer, at]) => {
      const w = window as any;
      w.__geoCalls = 0;
      // no following in these tests: the first fix is what they are about
      navigator.geolocation.watchPosition = () => 1;
      navigator.geolocation.clearWatch = () => {};
      navigator.geolocation.getCurrentPosition = (ok: PositionCallback, fail?: PositionErrorCallback | null, o?: PositionOptions) => {
        w.__geoCalls++;
        setTimeout(() => {
          if (answer === 'coarse' && !o?.enableHighAccuracy) ok({ coords: { latitude: at.lat, longitude: at.lon, accuracy: 2000 } } as GeolocationPosition);
          else fail?.({ code: 2, PERMISSION_DENIED: 1, message: 'no fix' } as GeolocationPositionError);
        }, 10);
      };
    },
    [answer, NEAR_CORNAVIN] as const,
  );
}
const geoCalls = (page: Page) => page.evaluate(() => (window as any).__geoCalls as number);
const CHOOSING = 'Click or tap the map where the route starts.';

test.describe('where the route starts', () => {
  test('a computer without GPS: the precise request fails, the coarse one answers', async ({ page }) => {
    await stubGeolocation(page, 'coarse');
    await open(page);
    await route(page, 'ANN', undefined, 'Annemasse');
    const panel = journeyPanel(page, 'Annemasse');
    await expect(panel.getByRole('listitem')).toHaveCount(3);
    await expect(panel.getByText('From your position')).toBeVisible();
    expect(await geoCalls(page)).toBe(2);
    // where the browser found the user is not written to the URL
    await expect.poll(() => page.evaluate(() => location.hash)).toContain('route=ANN');
    expect(await page.evaluate(() => location.hash)).not.toContain('from=');
  });

  test('says so when no position can be found, and offers the map', async ({ page }) => {
    await stubGeolocation(page, 'never');
    await open(page);
    await route(page, 'ANN', undefined, 'Annemasse');
    const panel = journeyPanel(page, 'Annemasse');
    await expect(panel.getByText('Your position could not be found. Try again, or choose your start on the map.')).toBeVisible();
    expect(await geoCalls(page)).toBe(4); // twice when the app opened, twice for the route
    await expect(panel.getByRole('button', { name: 'Choose on the map' })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Find my position' })).toBeVisible();
  });

  test('on a page that is not on https the browser is not asked, and the panel says why', async ({ page }) => {
    await stubGeolocation(page, 'coarse');
    await page.addInitScript(() => Object.defineProperty(window, 'isSecureContext', { value: false }));
    await open(page);
    await route(page, 'ANN', undefined, 'Annemasse');
    const panel = journeyPanel(page, 'Annemasse');
    await expect(
      panel.getByText('Browsers only share your position with pages opened over https or on localhost, and this page is not. Choose your start on the map.'),
    ).toBeVisible();
    expect(await geoCalls(page)).toBe(0);
    await expect(panel.getByRole('button', { name: 'Find my position' })).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Choose on the map' })).toBeVisible();
  });

  test('a click on the map sets the start, selects nothing, and the start is kept for the next route', async ({ page }) => {
    await stubGeolocation(page, 'never');
    await open(page);
    // a stop on the map to click on: the click must be the route's, not the stop's
    type Stop = { id: string; lon: number; lat: number };
    const cornavin = () =>
      page.evaluate((near) => {
        const l = (window as any).__lemanlive;
        const s = (l.stops() as Stop[]).find((x) => Math.abs(x.lat - near.lat) < 0.002 && Math.abs(x.lon - near.lon) < 0.002);
        return s ? { ...(l.project(s.lon, s.lat) as { x: number; y: number }), lat: s.lat, lon: s.lon } : null;
      }, NEAR_CORNAVIN);
    await expect.poll(cornavin, { timeout: 30_000 }).not.toBeNull();
    await page.evaluate(() => (window as any).__lemanlive.freeze(true));
    await page.evaluate(() => (window as any).__lemanlive.settled());
    const at = (await cornavin())!;

    await route(page, 'ANN', undefined, 'Annemasse');
    const panel = journeyPanel(page, 'Annemasse');
    const choose = panel.getByRole('button', { name: 'Choose on the map' });
    await expect(panel.getByText('Your position could not be found.', { exact: false })).toBeVisible();

    // Escape gives up choosing, not the route
    await choose.click();
    await expect(panel.getByText(CHOOSING)).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expect(page.locator('.maplibregl-canvas-container')).toHaveCSS('cursor', 'crosshair');
    await page.keyboard.press('Escape');
    await expect(panel.getByText(CHOOSING)).toHaveCount(0);
    await expect(panel).toBeVisible();
    await expect(page.locator('.maplibregl-canvas-container')).not.toHaveCSS('cursor', 'crosshair');

    await choose.click();
    await page.mouse.click(at.x, at.y);
    await expect(panel.getByRole('listitem')).toHaveCount(3);
    await expect(panel.getByText('From the point chosen on the map')).toBeVisible();
    await expect(panel.getByText(CHOOSING)).toHaveCount(0);
    // no stop or trip panel opened
    await expect(page.getByRole('button', { name: 'Route here' })).toHaveCount(0);
    await expect(tripPanel(page)).toHaveCount(0);
    const here = (await drawn(page)).here!;
    expect(here.lat).toBeCloseTo(at.lat, 3);
    expect(here.lon).toBeCloseTo(at.lon, 3);
    await expect(page.getByRole('img', { name: 'Start of the route' })).toBeVisible();
    // a chosen start is in the URL
    await expect.poll(() => page.evaluate(() => location.hash)).toMatch(/route=ANN&from=46\.2\d+,6\.1\d+/);
    const calls = await geoCalls(page);

    // the next route starts there at once, without asking the browser
    await panel.getByRole('button', { name: 'Close' }).click();
    await expect(panel).toHaveCount(0);
    expect(await page.evaluate(() => location.hash)).not.toContain('route=');
    await route(page, 'ANN', undefined, 'Annemasse');
    await expect(panel.getByRole('listitem')).toHaveCount(3);
    expect(await geoCalls(page)).toBe(calls);

    // and a click on the same stop, when the map is not waiting for it, selects the stop (the camera went to the route)
    await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.moving() as boolean)).toBe(false);
    await page.evaluate(() => (window as any).__lemanlive.settled());
    const now = (await cornavin())!;
    await page.mouse.click(now.x, now.y);
    await expect(page.getByRole('button', { name: 'Route here' })).toBeVisible();
  });

  test('a link with a start restores the route without asking the browser', async ({ page }) => {
    await stubGeolocation(page, 'coarse');
    await page.goto(`${server.baseURL}/?debug=1#route=8501010&from=${NEAR_CORNAVIN.lat},${NEAR_CORNAVIN.lon}`);
    const panel = journeyPanel(page, 'Annemasse');
    await expect(panel.getByRole('listitem')).toHaveCount(3);
    await expect(panel.getByText('From the point chosen on the map')).toBeVisible();
    expect(await geoCalls(page)).toBe(0);
    expect(await page.evaluate(() => location.hash)).toContain('route=8501010&from=46.21040,6.14260');
  });

  test('a link without a start opens the route and waits for one, without asking the browser', async ({ page }) => {
    await stubGeolocation(page, 'coarse');
    await page.goto(`${server.baseURL}/?debug=1#route=8501010`);
    const panel = journeyPanel(page, 'Annemasse');
    await expect(panel.getByText('Choose where this route starts.')).toBeVisible();
    await expect(panel.getByRole('listitem')).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Choose on the map' })).toBeVisible();
    expect(await geoCalls(page)).toBe(0);
    expect(await page.evaluate(() => location.hash)).toContain('route=8501010');
    // the user's own click may ask
    await panel.getByRole('button', { name: 'Find my position' }).click();
    await expect(panel.getByRole('listitem')).toHaveCount(3);
    expect(await geoCalls(page)).toBe(2);
  });

  test('a link to a stop that does not exist opens no route', async ({ page }) => {
    await page.goto(`${server.baseURL}/?debug=1#route=nowhere&from=46.2,6.1`);
    await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible();
    await expect.poll(() => page.evaluate(() => location.hash)).not.toContain('route=');
    await expect(page.getByRole('region', { name: /^Route/ })).toHaveCount(0);
  });
});
