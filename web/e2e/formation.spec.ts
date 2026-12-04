import { expect, test, type Page, type Route } from '@playwright/test';
import { snap, startFixtureServer, STYLE, flat } from './fixture';

// Two fixture servers: Wednesday 2 December 08:10 (the SZU train S10 is running) and Saturday 5 December 07:05 (only a bus is).
let rail = { baseURL: '', stop: () => {} };
let bus = { baseURL: '', stop: () => {} };
test.beforeAll(async () => {
  rail = await startFixtureServer();
  const was = process.env.E2E_FAKE_NOW;
  process.env.E2E_FAKE_NOW = '2026-12-05T07:05:00+01:00';
  try {
    bus = await startFixtureServer();
  } finally {
    if (was === undefined) delete process.env.E2E_FAKE_NOW;
    else process.env.E2E_FAKE_NOW = was;
  }
});
test.afterAll(() => {
  rail.stop();
  bus.stop();
});
test.beforeEach(async ({ page }) => {
  await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ json: STYLE }));
  await flat(page);
});

const TRAIN = 'ch:20261202:t_rail';
const LENGTHS = [25, 25, 25, 25, 25, 25, 25, 26.4]; // 201.4 m
const eight = {
  cars: LENGTHS.map((length, i) => ({ length, type: i === 7 ? 'Re460' : 'B(2E)', first: i === 5 ? 80 : 0, second: i === 5 || i === 7 ? 0 : 70, restaurant: i === 4, closed: i === 7, traction: i === 7 })),
  length: 201.4,
  source: 'SBB formation data',
};

/** Answers every formation request with `body` (null: 404) and counts the requests by trip id. */
async function stubFormations(page: Page, body: unknown | null): Promise<string[]> {
  const asked: string[] = [];
  await page.route('**/api/trips/*/formation', async (route: Route) => {
    asked.push(decodeURIComponent(new URL(route.request().url()).pathname.split('/')[3]));
    if (body === null) await route.fulfill({ status: 404, json: { title: 'Not Found', status: 404 } });
    else await route.fulfill({ json: body, headers: { 'cache-control': 'no-store' } });
  });
  return asked;
}

const hook = (page: Page) => ({
  vehicles: () => page.evaluate(() => (window as any).__lemanlive.vehicles() as { id: string; mode: string; dims: { cars: number; carLength: number } }[]),
  jumpTo: (id: string, zoom: number) => page.evaluate(([i, z]) => (window as any).__lemanlive.jumpTo(i, z), [id, zoom] as const),
  settled: () => page.evaluate(() => (window as any).__lemanlive.settled()),
  level: () => page.evaluate(() => (window as any).__lemanlive.level() as string),
});

test('a selected train shows its cars: the count, the length, a strip of eight rectangles and a text for screen readers', async ({ page }) => {
  const asked = await stubFormations(page, eight);
  await page.goto(`${rail.baseURL}/?debug=1#trip=${encodeURIComponent(TRAIN)}`);
  const panel = page.getByRole('region').filter({ has: page.getByRole('button', { name: 'Follow' }) });
  await expect(panel.getByText('8 cars · 201 m')).toBeVisible({ timeout: 30_000 });
  await expect(panel.locator('.strip .car')).toHaveCount(8);
  await expect(panel.locator('.strip .car.closed')).toHaveCount(1);
  const strip = panel.getByRole('img', { name: /^8 cars, front first: / });
  await expect(strip).toBeVisible();
  const label = (await strip.getAttribute('aria-label'))!;
  expect(label).toContain('1st class'); // car 6
  expect(label).toContain('restaurant'); // car 5
  expect(label.endsWith('locomotive or power car, closed')).toBe(true); // the locomotive, last
  await expect(panel.locator('.strip .car').nth(7)).toHaveText(''); // a traction car carries no class mark
  // class marks and the restaurant mark are in the strip
  await expect(panel.locator('.strip .car').nth(5)).toHaveText('1');
  await expect(panel.locator('.strip .car').nth(0)).toHaveText('2');
  await expect(panel.locator('.strip .car .mark')).toHaveText('R');
  expect(asked).toEqual([TRAIN]); // asked once, though the detail refreshes
  // the credit is in the feeds panel
  await page.getByRole('button', { name: /Timetable only|Delays|Checking/ }).click();
  await expect(page.getByText('Train formations: opentransportdata.swiss')).toBeVisible();
  await page.getByRole('button', { name: 'Close' }).last().click();
  await snap(page, 'cache/screenshots/formation/panel.png');
});

test('as a model, the train is drawn with its real number of cars; a 404 leaves the category default', async ({ page }) => {
  const h = hook(page);
  const asked = await stubFormations(page, eight);
  await page.goto(`${rail.baseURL}/?debug=1`);
  await expect.poll(async () => (await h.vehicles()).length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  const before = (await h.vehicles()).find((v) => v.id === TRAIN)!;
  expect(before.mode).toBe('rail');
  expect(before.dims.cars).toBe(4); // S: the default
  expect(asked).toEqual([]); // not asked below the models level
  await h.jumpTo(TRAIN, 17);
  await h.settled();
  expect(await h.level()).toBe('models');
  await expect.poll(async () => (await h.vehicles()).find((v) => v.id === TRAIN)?.dims, { timeout: 30_000 }).toEqual({ cars: 8, carLength: 201.4 / 8, gap: 1 });
  expect(asked).toEqual([TRAIN]);
  await h.settled();
  await snap(page, 'cache/screenshots/formation/zoom17.png');

  // the same view with a service that knows nothing
  const other = await page.context().newPage();
  await other.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ json: STYLE }));
  await flat(other);
  const asked404 = await stubFormations(other, null);
  const o = hook(other);
  await other.goto(`${rail.baseURL}/?debug=1`);
  await expect.poll(async () => (await o.vehicles()).length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  await o.jumpTo(TRAIN, 17);
  await o.settled();
  await expect.poll(() => asked404.length, { timeout: 30_000 }).toBe(1);
  await other.waitForTimeout(1500);
  expect((await o.vehicles()).find((v) => v.id === TRAIN)!.dims.cars).toBe(4);
  expect(asked404).toEqual([TRAIN]); // a 404 is remembered, not retried
  await other.close();
});

test('a bus is never looked up, selected or drawn as a model', async ({ page }) => {
  const h = hook(page);
  const asked = await stubFormations(page, eight);
  await page.goto(`${bus.baseURL}/?debug=1`);
  await expect.poll(async () => (await h.vehicles()).length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  const [v] = await h.vehicles();
  expect(v.mode).toBe('bus');
  await h.jumpTo(v.id, 17);
  await h.settled();
  expect(await h.level()).toBe('models');
  await page.evaluate((i) => (location.hash = `#trip=${encodeURIComponent(i)}`), v.id);
  await expect(page.getByRole('region').filter({ has: page.getByRole('button', { name: 'Follow' }) })).toBeVisible();
  await page.waitForTimeout(2000);
  expect(asked).toEqual([]);
  await expect(page.locator('.strip .car')).toHaveCount(0);
});
