import { expect, test, type Page } from '@playwright/test';
import { snap, startFixtureServer, STYLE, flat } from './fixture';

// The user's position: the dot, the map going there when the app opens plainly, and the button that goes back to it.
let server = { baseURL: '', stop: () => {} };
test.beforeAll(async () => {
  server = await startFixtureServer();
});
test.afterAll(() => server.stop());
test.beforeEach(async ({ page }) => {
  await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ json: STYLE }));
  await flat(page);
});

const CORNAVIN = { lat: 46.2104, lon: 6.1426 };
const PLAINPALAIS = { lat: 46.1991, lon: 6.142 };
const PARIS = { lat: 48.8566, lon: 2.3522 };
const DEFAULT_VIEW = 'map=11.50/46.2000/6.1900/-15/50';
const LINK = '#map=12.00/46.2500/6.3000/0/0';

type Drawn = { status: string; here: { lat: number; lon: number } | null; accuracy: number | null; ring: boolean };
const position = (page: Page) => page.evaluate(() => (window as any).__lemanlive.position() as Drawn);
const hash = (page: Page) => page.evaluate(() => location.hash);
const project = (page: Page, p: { lat: number; lon: number }) =>
  page.evaluate((p) => (window as any).__lemanlive.project(p.lon, p.lat) as { x: number; y: number }, p);
const still = async (page: Page) => {
  await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.moving() as boolean)).toBe(false);
};
const locate = (page: Page) => page.locator('button.locate');
/** Counts every call the page makes to the Geolocation API in `window.__geoCalls`. */
const countCalls = (page: Page) =>
  page.addInitScript(() => {
    const w = window as any;
    w.__geoCalls = 0;
    for (const name of ['getCurrentPosition', 'watchPosition'] as const) {
      const real = (navigator.geolocation[name] as (...a: unknown[]) => unknown).bind(navigator.geolocation);
      (navigator.geolocation as any)[name] = (...args: unknown[]) => {
        w.__geoCalls++;
        return real(...args);
      };
    }
  });
const geoCalls = (page: Page) => page.evaluate(() => (window as any).__geoCalls as number);

async function open(page: Page, hash = ''): Promise<void> {
  await page.goto(`${server.baseURL}/?debug=1${hash}`);
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible();
  await page.waitForFunction(() => typeof (window as any).__lemanlive?.position === 'function');
}
const at = async ({ context }: { context: import('@playwright/test').BrowserContext }, p: { lat: number; lon: number }) => {
  await context.grantPermissions(['geolocation']);
  await context.setGeolocation({ latitude: p.lat, longitude: p.lon, accuracy: 40 });
};

test.describe('a plain open', () => {
  test('goes to the position, shows the dot with its circle, and follows the device without moving the map', async ({ page, context }) => {
    await at({ context }, CORNAVIN);
    await open(page);
    // centred there at zoom 14, bearing and pitch as they were
    await expect.poll(() => hash(page)).toContain('map=14.00/46.2104/6.1426/-15/50');
    await expect(page.getByRole('img', { name: 'Your position' })).toBeVisible();
    const p = await position(page);
    expect(p).toMatchObject({ status: 'located', accuracy: 40, ring: true });
    expect(p.here!.lat).toBeCloseTo(CORNAVIN.lat, 5);
    await expect(locate(page)).toHaveAttribute('data-state', 'on');
    await expect(page.getByRole('button', { name: 'Go to my position' })).toBeVisible();
    await page.evaluate(() => (window as any).__lemanlive.settled());
    await snap(page, 'cache/screenshots/position.png');
    // the position is not in the URL beyond the view the user can see
    expect(await hash(page)).not.toContain('from=');

    // the device moves: the dot follows, the camera stays
    await context.setGeolocation({ latitude: PLAINPALAIS.lat, longitude: PLAINPALAIS.lon, accuracy: 25 });
    await expect.poll(async () => (await position(page)).here?.lat).toBeCloseTo(PLAINPALAIS.lat, 5);
    expect((await position(page)).accuracy).toBe(25);
    await page.waitForTimeout(700); // longer than the URL's throttle: a camera move would have been written
    expect(await hash(page)).toContain('map=14.00/46.2104/6.1426/-15/50');
  });

  test('stays on the default view, silently, when the position is refused', async ({ page }) => {
    await open(page); // no permission: the browser refuses
    await expect(locate(page)).toHaveAttribute('data-state', 'error');
    await expect(locate(page)).toHaveAttribute('title', /The browser did not share your position\.|Location is blocked for this site/);
    expect(await position(page)).toMatchObject({ here: null, ring: false });
    expect(await hash(page)).toContain(DEFAULT_VIEW);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByText(/your position/i)).toHaveCount(0); // nothing on the page says so unasked
  });

  test('stays on the default view on a page that is not on https, and the button says why', async ({ page }) => {
    await countCalls(page);
    await page.addInitScript(() => Object.defineProperty(window, 'isSecureContext', { value: false }));
    await open(page);
    await expect(locate(page)).toHaveAttribute('data-state', 'error');
    await expect(locate(page)).toHaveAttribute(
      'title',
      'Browsers only share your position with pages opened over https or on localhost, and this page is not.',
    );
    expect(await geoCalls(page)).toBe(0);
    expect(await hash(page)).toContain(DEFAULT_VIEW);
  });

  test('shows the dot but stays on the default view when the position is outside the area', async ({ page, context }) => {
    await at({ context }, PARIS);
    await open(page);
    await expect.poll(async () => (await position(page)).status).toBe('located');
    expect((await position(page)).here!.lat).toBeCloseTo(PARIS.lat, 4);
    await page.waitForTimeout(700);
    expect(await hash(page)).toContain(DEFAULT_VIEW);
    // asked for, the map does go there
    await locate(page).click();
    await expect.poll(() => hash(page)).toContain('map=14.00/48.8566/2.3522');
  });

  test('does not take the map from a user who moved it before the position came', async ({ page }) => {
    // a browser that answers when the test says so
    await page.addInitScript((p) => {
      const w = window as any;
      navigator.geolocation.watchPosition = () => 1;
      navigator.geolocation.clearWatch = () => {};
      navigator.geolocation.getCurrentPosition = (ok: PositionCallback) => {
        w.__answer = () => ok({ coords: { latitude: p.lat, longitude: p.lon, accuracy: 30 } } as GeolocationPosition);
      };
    }, CORNAVIN);
    await open(page);
    await expect(locate(page)).toHaveAttribute('data-state', 'locating');
    await page.mouse.move(400, 400);
    await page.mouse.down();
    await page.mouse.move(500, 450, { steps: 5 });
    await page.mouse.up();
    await still(page);
    await expect.poll(() => hash(page)).not.toContain(DEFAULT_VIEW);
    const moved = await hash(page);

    await page.evaluate(() => (window as any).__answer());
    await expect.poll(async () => (await position(page)).status).toBe('located');
    await expect(page.getByRole('img', { name: 'Your position' })).toBeAttached();
    await page.waitForTimeout(700);
    expect(await hash(page)).toBe(moved);
  });
});

test.describe('a link', () => {
  test('never asks when the permission is not granted', async ({ page }) => {
    await countCalls(page);
    await open(page, LINK);
    await page.evaluate(() => (window as any).__lemanlive.settled());
    await page.waitForTimeout(300);
    expect(await geoCalls(page)).toBe(0);
    await expect(locate(page)).toHaveAttribute('data-state', 'off');
    expect(await position(page)).toMatchObject({ status: 'idle', here: null });
    expect(await hash(page)).toContain(LINK.slice(1));
  });

  test('never asks when the browser cannot say whether it is granted', async ({ page, context }) => {
    await at({ context }, CORNAVIN);
    await countCalls(page);
    await page.addInitScript(() => (navigator.permissions.query = () => Promise.reject(new TypeError('not supported'))));
    await open(page, LINK);
    await page.waitForTimeout(300);
    expect(await geoCalls(page)).toBe(0);
  });

  test('shows the dot when the permission is already granted, and leaves the camera where the link put it', async ({ page, context }) => {
    await at({ context }, CORNAVIN);
    await open(page, LINK);
    await expect.poll(async () => (await position(page)).status).toBe('located');
    await expect(locate(page)).toHaveAttribute('data-state', 'on');
    await page.waitForTimeout(700);
    expect(await hash(page)).toContain(LINK.slice(1));
  });
});

test.describe('the button', () => {
  test('goes back to the position every time, keeps a closer zoom, and does not hold the camera', async ({ page, context }) => {
    await at({ context }, CORNAVIN);
    await open(page);
    await expect.poll(() => hash(page)).toContain('map=14.00/46.2104/6.1426');
    const size = page.viewportSize()!;
    const centred = async () => {
      const p = await project(page, CORNAVIN);
      return Math.hypot(p.x - size.width / 2, p.y - size.height / 2);
    };

    // pan away, and come back
    await page.mouse.move(400, 400);
    await page.mouse.down();
    await page.mouse.move(650, 520, { steps: 5 });
    await page.mouse.up();
    await still(page);
    expect(await centred()).toBeGreaterThan(100);
    await locate(page).click();
    await expect.poll(centred).toBeLessThan(2);
    await still(page);
    await expect.poll(() => hash(page)).toContain('map=14.00/46.2104/6.1426/-15/50'); // zoom, bearing and pitch as before
    // not a toggle: the dot is still there, the button still on
    await expect(locate(page)).toHaveAttribute('data-state', 'on');
    await expect(page.getByRole('img', { name: 'Your position' })).toBeVisible();

    // closer than the boot zoom: the click keeps that zoom
    await page.getByRole('button', { name: 'Zoom in' }).click();
    await still(page);
    await page.getByRole('button', { name: 'Zoom in' }).click();
    await still(page);
    await page.mouse.move(400, 400);
    await page.mouse.down();
    await page.mouse.move(600, 300, { steps: 5 });
    await page.mouse.up();
    await still(page);
    await locate(page).click();
    await expect.poll(centred).toBeLessThan(2);
    await still(page);
    await expect.poll(() => hash(page)).toContain('map=16.00/46.2104/6.1426');

    // the camera is not held: the user pans away and the map stays away, even when the device moves
    await page.mouse.move(400, 400);
    await page.mouse.down();
    await page.mouse.move(600, 500, { steps: 5 });
    await page.mouse.up();
    await still(page);
    await context.setGeolocation({ latitude: PLAINPALAIS.lat, longitude: PLAINPALAIS.lon });
    await expect.poll(async () => (await position(page)).here?.lat).toBeCloseTo(PLAINPALAIS.lat, 5);
    await page.waitForTimeout(300);
    expect(await centred()).toBeGreaterThan(100);
  });

  test('asks for the position when it is not known, then goes there', async ({ page, context }) => {
    await at({ context }, CORNAVIN);
    await page.addInitScript(() => (navigator.permissions.query = () => Promise.reject(new TypeError('not supported'))));
    await open(page, LINK); // a link: nothing asked yet
    await page.waitForTimeout(300);
    await expect(locate(page)).toHaveAttribute('data-state', 'off');
    await locate(page).click();
    await expect.poll(() => hash(page)).toContain('map=14.00/46.2104/6.1426/0/0');
    await expect(locate(page)).toHaveAttribute('data-state', 'on');
  });

  test('puts the position in the middle of the map an open panel leaves free, and ends a follow', async ({ page, context }) => {
    await at({ context }, CORNAVIN);
    await open(page, '#map=11.50/46.2000/6.1900/-15/50'); // a link, so the map stays where the vehicles are
    await expect.poll(async () => (await position(page)).status).toBe('located');
    // a vehicle, selected and followed
    await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
    await still(page);
    const target = await page.evaluate(() => {
      const l = (window as any).__lemanlive;
      for (const v of l.vehicles()) {
        const p = l.screenPoint(v.id);
        if (p && p.x > 60 && p.x < window.innerWidth - 400 && p.y > 60 && p.y < window.innerHeight - 100) return p as { x: number; y: number };
      }
      return null;
    });
    expect(target).not.toBeNull();
    await page.mouse.click(target!.x, target!.y);
    const follow = page.getByRole('button', { name: 'Follow' });
    await follow.click();
    await expect(follow).toHaveAttribute('aria-pressed', 'true');

    await expect(locate(page)).toBeVisible(); // beside the zoom buttons, clear of the panel
    await locate(page).click();
    await expect(follow).toHaveAttribute('aria-pressed', 'false');
    const size = page.viewportSize()!;
    const panel = (await follow.locator('xpath=ancestor::*[@role="region"][1]').boundingBox())!;
    await still(page);
    const p = await project(page, CORNAVIN);
    expect(Math.abs(p.x - panel.x / 2)).toBeLessThan(2);
    expect(Math.abs(p.y - size.height / 2)).toBeLessThan(2);
  });

  test('is in reach on a 360 px phone, clear of the other controls', async ({ page, context }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await at({ context }, CORNAVIN);
    await open(page);
    const b = (await locate(page).boundingBox())!;
    // the size of the zoom buttons beside it (44 px under a finger: the same token)
    const zoom = (await page.getByRole('button', { name: 'Zoom in' }).boundingBox())!;
    expect(b.width).toBe(zoom.width);
    expect(b.height).toBe(zoom.height);
    expect(b.y).toBe(zoom.y);
    expect(b.x + b.width).toBeLessThanOrEqual(zoom.x);
    for (const name of ['Zoom in', 'Aerial']) {
      const o = (await page.getByRole('button', { name }).boundingBox())!;
      const apart = b.x + b.width <= o.x + 1 || o.x + o.width <= b.x + 1 || b.y + b.height <= o.y + 1 || o.y + o.height <= b.y + 1;
      expect(apart, `clear of ${name}`).toBe(true);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await locate(page).click(); // nothing covers it
    await expect(locate(page)).toHaveAttribute('data-state', 'on');
  });
});
