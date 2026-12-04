import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';

import { snap, flat } from './fixture';
const repo = path.resolve(import.meta.dirname, '../..');

let server: ChildProcess | undefined;
let baseURL = '';
let serverLog = '';

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

test.beforeAll(async () => {
  // a small temp dir, left to the OS temp cleaner
  const tmp = mkdtempSync(path.join(tmpdir(), 'lemanlive-e2e-'));

  const zip = path.join(tmp, 'fixture.zip');
  execFileSync('zip', ['-q', '-r', zip, '.'], { cwd: path.join(repo, 'internal/timetable/testdata/feed-mini') });
  const feeds = path.join(tmp, 'feeds.yaml');
  writeFileSync(feeds, `feeds:\n  - id: ch\n    name: Fixture\n    static_url: ${zip}\n    attribution: "Fixture data"\n`);

  // the binary global-setup built with the debug web bundle (bin/ is not used)
  const bin = process.env.E2E_BIN;
  if (!bin) throw new Error('E2E_BIN is not set: run through playwright.config.ts (global setup builds it)');

  const port = await freePort();
  baseURL = `http://127.0.0.1:${port}`;
  const workdir = path.join(tmp, 'work'); // not the repo, so its .env is not loaded
  mkdirSync(workdir);
  server = spawn(bin, [], {
    cwd: workdir,
    env: {
      PATH: process.env.PATH,
      LEMANLIVE_FEEDS: feeds,
      LEMANLIVE_CACHE: path.join(tmp, 'cache'),
      LEMANLIVE_ADDR: `127.0.0.1:${port}`,
      LEMANLIVE_FAKE_NOW: process.env.E2E_FAKE_NOW ?? '2026-12-02T08:10:00+01:00',
    },
  });
  server.stdout?.on('data', (d) => (serverLog += d));
  server.stderr?.on('data', (d) => (serverLog += d));

  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      if ((await fetch(`${baseURL}/healthz`)).ok) break;
    } catch {
      // not listening yet
    }
    if (server.exitCode !== null) throw new Error(`server exited early:\n${serverLog}`);
    if (Date.now() > deadline) throw new Error(`server not healthy in 60 s:\n${serverLog}`);
    await new Promise((r) => setTimeout(r, 200));
  }
});

test.afterAll(() => {
  server?.kill('SIGTERM');
});

// The map style is served locally so the suite runs offline: a background, and one empty source that carries the
// OpenStreetMap attribution the real style has. No glyphs or sprite are referenced, so none are requested.
// E2E_REMOTE_STYLE=1 uses the real style (for screenshots with map context).
const STYLE = {
  version: 8,
  name: 'e2e',
  sources: {
    osm: {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
      attribution: '<a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a>',
    },
  },
  layers: [
    { id: 'background', type: 'background', paint: { 'background-color': '#1c2027' } },
    { id: 'osm', type: 'fill', source: 'osm', paint: { 'fill-color': '#2a2f38' } },
  ],
};
test.beforeEach(async ({ page }) => {
  if (!process.env.E2E_REMOTE_STYLE) await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ json: STYLE }));
  await flat(page);
});

/** The trip panel: the region holding the Follow button (its accessible name is the trip's title). */
const tripPanel = (page: import('@playwright/test').Page) =>
  page.getByRole('region').filter({ has: page.getByRole('button', { name: 'Follow' }) });
/** Waits until the map is still with its tiles loaded and two more frames are drawn. */
const settled = (page: import('@playwright/test').Page) => page.evaluate(() => (window as any).__lemanlive.settled());
/** Stops the vehicles' clock and waits for a drawn frame: click targets (from the drawn frame) then hold still. */
const still = async (page: import('@playwright/test').Page) => {
  await page.evaluate(() => (window as any).__lemanlive.freeze(true));
  await settled(page);
};
/** Waits until the element's CSS animations (the panel's entrance) have finished. */
const animated = (loc: import('@playwright/test').Locator) => loc.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));

test('shows live vehicles and the timetable-only status line', async ({ page }) => {
  await page.goto(`${baseURL}/?debug=1`);
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible();

  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const strip = page.getByRole('button', { name: 'Timetable only' });
  await expect(strip).toBeVisible({ timeout: 10_000 });
  await expect(strip).toHaveText('Timetable only');

  // the feeds panel opens and closes from the keyboard, and focus returns to the strip
  await strip.click();
  const panel = page.getByRole('dialog');
  await expect(panel.getByText('Vehicle positions are estimated from timetables and reported delays.')).toBeVisible();
  await expect(panel.getByText('Fixture', { exact: true })).toBeVisible();
  await expect(panel.getByText('Fixture data')).toBeVisible();
  await expect(panel.getByText('Timetable only')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Close' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(strip).toBeFocused();

  // the old chip markup is gone, and the wording rules hold
  await expect(page.locator('.dot, .pill')).toHaveCount(0);
  const text = await page.locator('body').innerText();
  expect(text).not.toMatch(/GPS|live position/i);
});

test('stays inside a 360 px screen with the attribution visible', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Timetable only' })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('link', { name: 'OpenStreetMap' })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.maplibregl-ctrl-attrib')).toContainText('OpenStreetMap');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('opens the panel with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${baseURL}/?debug=1`);
  await page.getByRole('button', { name: 'Timetable only' }).click({ timeout: 15_000 });
  await expect(page.getByRole('dialog')).toBeVisible();
});

test('zoom buttons stay clickable at 360 px, panel closed and open', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible();
  const strip = page.getByRole('button', { name: 'Timetable only' });
  await expect(strip).toBeVisible({ timeout: 10_000 });
  const zoom = () => page.evaluate(() => (window as any).__lemanlive.zoom() as number);
  for (const open of [false, true]) {
    if (open) await strip.click();
    const before = await zoom();
    await page.getByRole('button', { name: 'Zoom in' }).click({ timeout: 3_000 });
    await expect.poll(zoom).toBeGreaterThan(before);
  }
});

test('the strip and the attribution do not overlap at 500 px', async ({ page }) => {
  await page.setViewportSize({ width: 500, height: 800 });
  await page.goto(`${baseURL}/?debug=1`);
  const strip = page.getByRole('button', { name: 'Timetable only' });
  await expect(strip).toBeVisible({ timeout: 10_000 });
  const attr = page.locator('.maplibregl-ctrl-attrib');
  await expect(attr).toBeVisible();
  const a = (await strip.boundingBox())!;
  const b = (await attr.boundingBox())!;
  const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
  expect(apart).toBe(true);
});

test('the panel says why when the timetable is not loaded', async ({ page }) => {
  await page.route('**/api/stream*', (route) => route.abort()); // its status events would replace the empty feed list
  await page.route('**/api/status', (route) =>
    route.fulfill({
      json: { now: 1, feeds: [], error: 'download ch: Get: dial tcp: connect: connection refused' },
    }),
  );
  await page.goto(`${baseURL}/?debug=1`);
  await page.getByRole('button', { name: 'Timetable only' }).click({ timeout: 15_000 });
  await expect(page.getByRole('dialog').getByText('Timetable not loaded: download ch: Get: dial tcp: connect: connection refused')).toBeVisible();
});

// Bottom layout (576 px and up): the strip sits bottom-left, the attribution bottom-right.
// The strip never reads "75 s ago" while reconnecting (that state starts after 60 s, so it reads "1 min ago");
// 7200 s gives the widest text, "120 min ago".
for (const [width, silence] of [576, 640, 768, 1024].flatMap((w) => [75, 7200].map((s) => [w, s] as const))) {
  test(`the longest status text and the attribution do not overlap at ${width} px, ${silence} s silent`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`${baseURL}/?debug=1`);
    await expect(page.getByRole('button', { name: 'Timetable only' })).toBeVisible({ timeout: 10_000 });
    await page.evaluate((s) => (window as any).__lemanlive.forceSilence(s), silence);
    const strip = page.getByRole('button', { name: /^Reconnecting…/ });
    await expect(strip).toBeVisible();
    await expect(strip).toContainText(/Reconnecting… last update \d+ min ago/);
    const attr = page.locator('.maplibregl-ctrl-attrib');
    await expect(attr).toBeVisible();
    const a = (await strip.boundingBox())!;
    const b = (await attr.boundingBox())!;
    expect(a.y + a.height).toBeGreaterThan(400); // really the bottom layout
    const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
    expect(apart, `strip ${JSON.stringify(a)} attribution ${JSON.stringify(b)}`).toBe(true);
  });
}

test('tapping a dot opens the trip panel', async ({ page }) => {
  await page.goto(`${baseURL}/?debug=1`);
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  expect(await page.evaluate(() => (window as any).__lemanlive.zoom() as number)).toBeCloseTo(11.5, 1);

  // a vehicle that is on screen, clear of the status strip and the map controls
  await still(page);
  const point = await page.evaluate(() => {
    const l = (window as any).__lemanlive;
    for (const v of l.vehicles()) {
      const p = l.screenPoint(v.id);
      if (p && p.x > 60 && p.x < window.innerWidth - 400 && p.y > 60 && p.y < window.innerHeight - 100) return p;
    }
    return null;
  });
  expect(point).not.toBeNull();
  await page.mouse.click(point!.x, point!.y);

  const panel = tripPanel(page);
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('heading', { name: 'S10' })).toBeFocused();
  // the region is named by its heading, is not busy once loaded, and the loaded title was announced politely
  await expect(page.getByRole('region', { name: 'S10' })).toBeVisible();
  await expect(panel).toHaveAttribute('aria-busy', 'false');
  await expect(panel.getByRole('status')).toHaveText('S10 trip details loaded');
  await expect(panel.getByText('estimated position', { exact: false })).toBeVisible();
  await expect(panel.getByText(/^(Timetable only|On time|\+\d+ min)$/)).toBeVisible();
  await animated(panel);
  await snap(page, 'cache/screenshots/trip-panel-desktop.png');

  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole('region', { name: /^Map of/ })).toBeFocused();

  // an empty click closes it as well
  await page.mouse.click(point!.x, point!.y);
  await expect(panel).toBeVisible();
  await page.mouse.click(5, 120); // the left edge, under the Search button
  await expect(panel).toHaveCount(0);
});

test('the trip panel fits a 375 px screen', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 740 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const where = () =>
    page.evaluate(() => {
      const l = (window as any).__lemanlive;
      return l.screenPoint(l.vehicles()[0].id) as { x: number; y: number };
    });
  // the only fixture vehicle is off screen at this width: drag the map until it is near the middle
  await still(page);
  const off = await where();
  await page.mouse.move(180, 300);
  await page.mouse.down();
  await page.mouse.move(180 - (off.x - 180), 300 - (off.y - 250), { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await where()).x, { timeout: 5_000 }).toBeGreaterThan(10);
  const point = await where();
  await page.mouse.click(point.x, point.y);
  const panel = tripPanel(page);
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('list')).toBeVisible();
  await animated(panel);
  await snap(page, 'cache/screenshots/trip-panel-375.png');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

const FOLLOW_AT = (page: import('@playwright/test').Page, id: string) =>
  page.evaluate((i) => (window as any).__lemanlive.screenPoint(i) as { x: number; y: number }, id);

// The point the followed vehicle should sit at: the middle of the map the panel does not cover.
async function uncoveredCentre(page: import('@playwright/test').Page, panel: import('@playwright/test').Locator) {
  const view = page.viewportSize()!;
  const b = (await panel.boundingBox())!;
  const sheet = b.x <= 0.5 && b.x + b.width >= view.width - 0.5;
  return { box: b, x: sheet ? view.width / 2 : b.x / 2, y: sheet ? b.y / 2 : view.height / 2 };
}

test('follow keeps the vehicle in the free part of the map; dragging ends it', async ({ page }) => {
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  await still(page);
  const target = await page.evaluate(() => {
    const l = (window as any).__lemanlive;
    for (const v of l.vehicles()) {
      const p = l.screenPoint(v.id);
      if (p && p.x > 60 && p.x < window.innerWidth - 400 && p.y > 60 && p.y < window.innerHeight - 100) return { id: v.id as string, ...p };
    }
    return null;
  });
  expect(target).not.toBeNull();
  const id = target!.id;
  await page.mouse.click(target!.x, target!.y);
  const panel = tripPanel(page);
  const toggle = panel.getByRole('button', { name: 'Follow' });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(toggle).toHaveText('Follow');
  // the click selected the vehicle that was aimed at
  await expect.poll(() => page.evaluate(() => new URLSearchParams(location.hash.slice(1)).get('trip'))).toBe(id);
  await animated(panel);
  // the ease ends with the vehicle at the middle of the free map
  await expect.poll(async () => {
    const f = await uncoveredCentre(page, panel);
    const q = await FOLLOW_AT(page, id);
    return Math.hypot(q.x - f.x, q.y - f.y);
  }).toBeLessThan(4);
  const free = await uncoveredCentre(page, panel);
  const p = await FOLLOW_AT(page, id);
  expect(p.x < free.box.x || p.x > free.box.x + free.box.width || p.y < free.box.y || p.y > free.box.y + free.box.height).toBe(true);
  await snap(page, 'cache/screenshots/follow-desktop.png');

  // dragging ends it, and the map does not shift when it does (no leftover padding)
  const before = await FOLLOW_AT(page, id);
  await page.mouse.move(300, 300);
  await page.mouse.down();
  await page.mouse.move(300 - 120, 300 + 60, { steps: 6 });
  await page.mouse.up();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.moving())).toBe(false); // drag inertia over
  const after = await FOLLOW_AT(page, id);
  expect(Math.hypot(after.x - (before.x - 120), after.y - (before.y + 60))).toBeLessThan(60); // the whole drag inertia is fine (measured once it has ended); a leftover padding would shift it by ~130 px
});

test('an arrow key ends follow', async ({ page }) => {
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const id = await page.evaluate(() => (window as any).__lemanlive.vehicles()[0].id as string);
  await page.evaluate((i) => (window as any).__lemanlive.jumpTo(i, 12.5), id);
  await still(page);
  const p = await FOLLOW_AT(page, id);
  await page.mouse.click(p.x, p.y);
  const panel = tripPanel(page);
  const toggle = panel.getByRole('button', { name: 'Follow' });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await page.locator('canvas.maplibregl-canvas').focus();
  await page.keyboard.press('ArrowLeft');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
});

// A vehicle on screen clear of the panel, with the map at rest.
async function vehicleOnScreen(page: import('@playwright/test').Page) {
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const id = await page.evaluate(() => (window as any).__lemanlive.vehicles()[0].id as string);
  await page.evaluate((i) => (window as any).__lemanlive.jumpTo(i, 12.5), id);
  await still(page);
  return { id, ...(await FOLLOW_AT(page, id)) };
}
const camera = (page: import('@playwright/test').Page) =>
  page.evaluate(() => {
    const [zoom, , , bearing, pitch] = new URLSearchParams(location.hash.slice(1)).get('map')!.split('/').map(Number);
    return { zoom, bearing, pitch };
  });

test('a double click on a vehicle follows it and does not zoom', async ({ page }) => {
  await page.goto(`${baseURL}/?debug=1`);
  const v = await vehicleOnScreen(page);
  await page.mouse.dblclick(v.x, v.y);
  const panel = tripPanel(page);
  const toggle = panel.getByRole('button', { name: 'Follow' });
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => page.evaluate(() => new URLSearchParams(location.hash.slice(1)).get('trip'))).toBe(v.id);
  // the vehicle comes to the middle of the free map, at the zoom it was clicked at
  await expect.poll(async () => {
    const f = await uncoveredCentre(page, panel);
    const q = await FOLLOW_AT(page, v.id);
    return Math.hypot(q.x - f.x, q.y - f.y);
  }).toBeLessThan(4);
  expect(await page.evaluate(() => (window as any).__lemanlive.zoom())).toBeCloseTo(12.5, 5);
  // a double click on the bare map still zooms in
  await page.mouse.dblclick(40, 40);
  await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.zoom())).toBeGreaterThan(13.4);
});

test('rotating, tilting and zooming keep follow; the vehicle stays put', async ({ page }) => {
  await page.goto(`${baseURL}/?debug=1`);
  const v = await vehicleOnScreen(page);
  await page.mouse.dblclick(v.x, v.y);
  const panel = tripPanel(page);
  const toggle = panel.getByRole('button', { name: 'Follow' });
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  const offCentre = async () => {
    const f = await uncoveredCentre(page, panel);
    const q = await FOLLOW_AT(page, v.id);
    return Math.hypot(q.x - f.x, q.y - f.y);
  };
  await expect.poll(offCentre).toBeLessThan(4);
  const before = await camera(page);

  // the right button turns and tilts the map
  await page.mouse.move(200, 300);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(360, 240, { steps: 8 });
  await page.mouse.up({ button: 'right' });
  await expect.poll(async () => Math.abs((await camera(page)).bearing - before.bearing)).toBeGreaterThan(10);
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(offCentre).toBeLessThan(4);

  // the wheel zooms, away from the vehicle
  await page.mouse.move(120, 120);
  await page.mouse.wheel(0, -400);
  await expect.poll(async () => (await camera(page)).zoom).toBeGreaterThan(before.zoom + 0.3);
  await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.moving())).toBe(false);
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(offCentre).toBeLessThan(4);

  // shift and an arrow turns the map from the keyboard
  await page.locator('canvas.maplibregl-canvas').focus();
  const turned = await camera(page);
  await page.keyboard.press('Shift+ArrowLeft');
  await expect.poll(async () => Math.abs((await camera(page)).bearing - turned.bearing)).toBeGreaterThan(5);
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
});

test('a right-button drag turns the map the same way and as much anywhere on it', async ({ page }) => {
  await page.goto(`${baseURL}/?debug=1`);
  await vehicleOnScreen(page);
  const size = page.viewportSize()!;
  // 60 px to the right, at a height on the map: the bearing it adds
  const turn = async (y: number) => {
    const before = (await camera(page)).bearing;
    await page.mouse.move(size.width / 2 - 30, y);
    await page.mouse.down({ button: 'right' });
    await page.mouse.move(size.width / 2 + 30, y, { steps: 6 });
    await page.waitForTimeout(300); // held still before the release: no inertia
    await page.mouse.up({ button: 'right' });
    await still(page);
    const turned = async () => ((((await camera(page)).bearing - before + 180) % 360) + 360) % 360 - 180; // the bearing wraps at 180
    await expect.poll(turned).not.toBe(0); // the URL is written a little after the map stops
    await page.waitForTimeout(500);
    return turned();
  };
  const top = await turn(60);
  const middle = await turn(size.height / 2);
  const bottom = await turn(size.height - 60);
  expect(middle).toBeGreaterThan(30);
  expect(Math.abs(top - middle)).toBeLessThan(2);
  expect(Math.abs(bottom - middle)).toBeLessThan(2);
});

test.describe('touch', () => {
  test.use({ hasTouch: true });
  test('a double tap on a vehicle follows it and does not zoom', async ({ page }) => {
    await page.goto(`${baseURL}/?debug=1`);
    const v = await vehicleOnScreen(page);
    await page.touchscreen.tap(v.x, v.y);
    await page.touchscreen.tap(v.x, v.y);
    const toggle = tripPanel(page).getByRole('button', { name: 'Follow' });
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await page.waitForTimeout(500); // a double-tap zoom would have run by now
    expect(await page.evaluate(() => (window as any).__lemanlive.zoom())).toBeCloseTo(12.5, 5);
  });
});

test('the follow toggle fits a 375 px screen and the vehicle clears the sheet', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 740 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const id = await page.evaluate(() => (window as any).__lemanlive.vehicles()[0].id as string);
  await page.evaluate((i) => (window as any).__lemanlive.jumpTo(i, 12.5), id);
  await still(page);
  const p = await FOLLOW_AT(page, id);
  await page.mouse.click(p.x, p.y);
  const panel = tripPanel(page);
  const toggle = panel.getByRole('button', { name: 'Follow' });
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await animated(panel);
  await expect.poll(async () => {
    const f = await uncoveredCentre(page, panel);
    const q = await FOLLOW_AT(page, id);
    return Math.hypot(q.x - f.x, q.y - f.y);
  }).toBeLessThan(4);
  const free = await uncoveredCentre(page, panel);
  const q = await FOLLOW_AT(page, id);
  expect(Math.hypot(q.x - free.x, q.y - free.y)).toBeLessThan(4);
  expect(q.y).toBeLessThan(free.box.y);
  await snap(page, 'cache/screenshots/follow-375.png');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
});

test('dots below zoom 12, oriented shapes above, with hysteresis', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const id = await page.evaluate(() => (window as any).__lemanlive.vehicles()[0].id as string);
  const at = async (zoom: number, name: string) => {
    await page.evaluate(([i, z]) => (window as any).__lemanlive.jumpTo(i, z), [id, zoom] as const);
    await settled(page);
    await snap(page, `cache/screenshots/vehicles-${name}.png`);
    return page.evaluate(() => (window as any).__lemanlive.level() as string);
  };
  expect(await at(11, 'z11')).toBe('dots');
  expect(await at(11.9, 'z11.9-dots')).toBe('dots');
  expect(await at(12.2, 'z12.2')).toBe('shapes');
  expect(await at(11.9, 'z11.9-shapes')).toBe('shapes'); // within the hysteresis band
  expect(await at(13, 'z13')).toBe('shapes');
  expect(await at(16.3, 'z16.3')).toBe('models');
  expect(await at(11.5, 'z11.5')).toBe('dots');
});

test('3D models from zoom 16: the fixture train and a synthetic train on a curve', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 750 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const shot = async (name: string) => {
    await settled(page);
    await snap(page, `cache/screenshots/models-${name}.png`);
  };
  const id = await page.evaluate(() => (window as any).__lemanlive.vehicles()[0].id as string);
  const at = async (zoom: number, pitch: number, name: string) => {
    await page.evaluate(([i, z, p]) => {
      const l = (window as any).__lemanlive;
      const v = l.vehicles().find((x: any) => x.id === i);
      l.camera({ lon: v.lon, lat: v.lat, zoom: z, pitch: p });
    }, [id, zoom, pitch] as const);
    await shot(name);
    return page.evaluate(() => (window as any).__lemanlive.level() as string);
  };
  expect(await at(16.3, 0, 'fixture-z16.3')).toBe('models');
  expect(await at(17, 50, 'fixture-z17-pitched')).toBe('models');

  // a long-distance train and a tram on a quarter circle of 180 m, heading north then east
  const where = await page.evaluate(() => {
    const v = (window as any).__lemanlive.vehicles()[0];
    return { lon: v.lon, lat: v.lat };
  });
  await page.evaluate((c) => {
    const R = 180;
    const mDeg = 111195.0802;
    const kx = mDeg * Math.cos((c.lat * Math.PI) / 180);
    const arc = (dx: number, dy: number) =>
      Array.from({ length: 91 }, (_, i) => {
        const a = (i * Math.PI) / 180;
        return [c.lon + (dx + R - R * Math.cos(a)) / kx, c.lat + (dy + R * Math.sin(a)) / mDeg];
      });
    const l = (window as any).__lemanlive;
    l.inject({ id: 'syn-ic', mode: 'rail', category: 'IC', line: 'IC5', operator: 'SBB', path: arc(0, 60), mid: 140 });
    l.inject({ id: 'syn-tram', mode: 'tram', category: 'T', line: '15', operator: 'TPG', path: arc(-40, 20), mid: 150 });
    l.inject({ id: 'syn-bus', mode: 'bus', category: 'B', line: '3', operator: 'TPG', path: arc(-80, 0), mid: 120 });
    l.camera({ lon: c.lon + 120 / kx, lat: c.lat + 150 / mDeg, zoom: 17.2, pitch: 0 });
  }, where);
  await shot('curve-z17');
  // close on the long-distance train, flat then pitched
  const mid = (c: { lon: number; lat: number }) => {
    const a = 140 / 180;
    const kx = 111195.0802 * Math.cos((c.lat * Math.PI) / 180);
    return { lon: c.lon + (180 - 180 * Math.cos(a)) / kx, lat: c.lat + (60 + 180 * Math.sin(a)) / 111195.0802 };
  };
  const m = mid(where);
  await page.evaluate((o) => (window as any).__lemanlive.camera({ ...o, zoom: 18.3 }), m);
  await shot('curve-z18');
  await page.evaluate((o) => (window as any).__lemanlive.camera({ ...o, zoom: 17.6, pitch: 55, bearing: 200 }), m);
  await shot('curve-pitched');
});

test('vehicles injected after load get their line label', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const id = await page.evaluate(() => (window as any).__lemanlive.vehicles()[0].id as string);
  await page.evaluate(([i, z]) => (window as any).__lemanlive.jumpTo(i, z), [id, 13.5] as const);
  await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.labels() as string[])).toEqual(['S10']);

  const where = await page.evaluate(() => {
    const v = (window as any).__lemanlive.vehicles()[0];
    return { lon: v.lon, lat: v.lat };
  });
  await page.evaluate((c) => {
    const mDeg = 111195.0802;
    const kx = mDeg * Math.cos((c.lat * Math.PI) / 180);
    const line = (dy: number) => [
      [c.lon - 100 / kx, c.lat + dy / mDeg],
      [c.lon + 100 / kx, c.lat + dy / mDeg],
    ];
    const l = (window as any).__lemanlive;
    l.inject({ id: 'syn-ic', mode: 'rail', category: 'IC', line: 'IC5', path: line(250), mid: 100 });
    l.inject({ id: 'syn-tram', mode: 'tram', category: 'T', line: '15', path: line(-250), mid: 100 });
    l.inject({ id: 'syn-bus', mode: 'bus', category: 'B', line: '3', path: line(-500), mid: 100 });
  }, where);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.labels() as string[]))
    .toEqual(['S10', 'IC5', '15', '3']);
  await settled(page);
  await snap(page, 'cache/screenshots/labels-after-inject.png');
});

test('labels follow a re-injected vehicle; noses, curve and fade screenshots', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 750 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const c = await page.evaluate(() => {
    const v = (window as any).__lemanlive.vehicles()[0];
    return { lon: v.lon, lat: v.lat };
  });
  const at = (a: number) => {
    // a straight eastbound 400 m path, shifted north by `a` metres
    const kx = 111195.0802 * Math.cos((c.lat * Math.PI) / 180);
    return [
      [c.lon, c.lat + (80 + a) / 111195.0802],
      [c.lon + 400 / kx, c.lat + (80 + a) / 111195.0802],
    ];
  };
  const inject = (path: number[][], extra: object = {}) =>
    page.evaluate(
      ([p, e]) =>
        (window as any).__lemanlive.inject({ id: 'syn', mode: 'rail', category: 'IC', line: 'IC9', operator: 'SBB', path: p, mid: 200, ...(e as object) }),
      [path, extra] as const,
    );
  const point = () =>
    page.evaluate(() => ((window as any).__lemanlive.labelPoints() as [string, number, number][]).find((l) => l[0] === 'IC9') ?? null);
  await page.evaluate((o) => (window as any).__lemanlive.camera(o), { ...c, zoom: 17.2, pitch: 0 });
  await inject(at(0));
  await expect.poll(point).not.toBeNull();
  const first = (await point())!;
  await inject(at(40)); // same id, a new object 40 m further north
  await expect.poll(async () => (await point())?.[2]).toBeGreaterThan(first[2] + 0.0002);

  // close, pitched, both ends of a multi-car train
  await inject(at(0));
  await page.evaluate((o) => (window as any).__lemanlive.camera(o), { ...c, lat: c.lat + 80 / 111195.0802, lon: c.lon + 200 / (111195.0802 * Math.cos((c.lat * Math.PI) / 180)), zoom: 17.4, pitch: 55, bearing: 150 });
  await settled(page);
  await snap(page, 'cache/screenshots/models-fix-train-noses.png');
  // half faded
  await inject(at(0), { alpha: 0.5 });
  await settled(page);
  await snap(page, 'cache/screenshots/models-fix-fade.png');
});

test('sun lighting and headlights: day, dusk and night screenshots of a train', async ({ page }) => {
  test.skip(!process.env.E2E_SHOTS, 'screenshot run only');
  await page.setViewportSize({ width: 1100, height: 750 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const c = await page.evaluate(() => {
    const v = (window as any).__lemanlive.vehicles()[0];
    return { lon: v.lon, lat: v.lat };
  });
  const kx = 111195.0802 * Math.cos((c.lat * Math.PI) / 180);
  await page.evaluate(
    ([c, kx]) => {
      const l = (window as any).__lemanlive;
      const y = c.lat + 80 / 111195.0802;
      l.inject({ id: 'syn-sun', mode: 'rail', category: 'IC', line: 'IC9', operator: 'SBB', path: [[c.lon, y], [c.lon + 400 / kx, y]], mid: 200 });
      l.camera({ lon: c.lon + 300 / kx, lat: y, zoom: 18.6, pitch: 55, bearing: 330 });
    },
    [c, kx] as const,
  );
  const shot = async (iso: string, name: string) => {
    await page.evaluate((t) => (window as any).__lemanlive.setTime(t), iso);
    await settled(page);
    await snap(page, `cache/screenshots/${name}.png`);
  };
  await shot('2026-12-02T11:30:00+01:00', 'light-day');
  await shot('2026-12-02T16:40:00+01:00', 'light-dusk');
  await shot('2026-12-02T18:30:00+01:00', 'light-night');
});

test('night legibility: operator colours side by side after dark', async ({ page }) => {
  test.skip(!process.env.E2E_SHOTS, 'screenshot run only');
  await page.setViewportSize({ width: 1100, height: 750 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const c = await page.evaluate(() => {
    const v = (window as any).__lemanlive.vehicles()[0];
    return { lon: v.lon, lat: v.lat };
  });
  const kx = 111195.0802 * Math.cos((c.lat * Math.PI) / 180);
  await page.evaluate(
    ([c, kx]) => {
      const l = (window as any).__lemanlive;
      const row = (n: number) => {
        const y = c.lat + (80 + n * 14) / 111195.0802;
        return [[c.lon, y], [c.lon + 300 / kx, y]];
      };
      l.inject({ id: 'n-sbb', mode: 'rail', category: 'IC', line: 'IC9', operator: 'SBB', path: row(0), mid: 200 });
      l.inject({ id: 'n-tpg', mode: 'tram', category: 'T', line: '15', operator: 'TPG', path: row(1), mid: 200 });
      l.inject({ id: 'n-lex', mode: 'rail', category: 'S', line: 'L1', operator: 'Léman Express', path: row(2), mid: 200 });
      l.inject({ id: 'n-sncf', mode: 'rail', category: 'TER', line: 'TER', operator: 'SNCF', path: row(3), mid: 200 });
      l.inject({ id: 'n-bus', mode: 'bus', category: 'B', line: '3', operator: 'TPG', path: row(4), mid: 200 });
      l.camera({ lon: c.lon + 200 / kx, lat: c.lat + 108 / 111195.0802, zoom: 18, pitch: 55, bearing: 330 });
      l.setTime('2026-12-02T23:00:00+01:00');
    },
    [c, kx] as const,
  );
  await settled(page);
  await snap(page, 'cache/screenshots/light-night-mixed.png');
});

test('stale trip in URL says the trip is gone and follows nothing', async ({ page }) => {
  await page.goto(`${baseURL}/?debug=1#map=13.00/46.2000/6.1500/0/0&trip=ch%3A19990101%3Agone&follow=1`);
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible();
  await page.waitForLoadState('networkidle');
  await expect(tripPanel(page).getByText('This trip is no longer in the timetable.')).toBeVisible();
  await expect.poll(() => page.evaluate(() => location.hash)).not.toContain('follow=');
  await expect(tripPanel(page).getByRole('button', { name: 'Follow' })).toHaveAttribute('aria-pressed', 'false');
  expect(await page.evaluate(() => location.search)).toBe('?debug=1');
  expect(await page.evaluate(() => (window as any).__lemanlive.zoom() as number)).toBeCloseTo(13, 1);
  await tripPanel(page).getByRole('button', { name: 'Close' }).click();
  await expect.poll(() => page.evaluate(() => location.hash)).toMatch(/^#map=13\.00\/46\.2000\/6\.15\d\d\/0\/0$/);
});

test('a link reopens the selected trip', async ({ page }) => {
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  await still(page);
  const point = await page.evaluate(() => {
    const l = (window as any).__lemanlive;
    for (const v of l.vehicles()) {
      const p = l.screenPoint(v.id);
      if (p && p.x > 60 && p.x < window.innerWidth - 400 && p.y > 60 && p.y < window.innerHeight - 100) return p;
    }
    return null;
  });
  expect(point).not.toBeNull();
  await page.mouse.click(point!.x, point!.y);
  const panel = tripPanel(page);
  await expect(panel).toBeVisible();
  const title = await panel.getByRole('heading').innerText();
  await expect.poll(() => page.evaluate(() => location.hash)).toContain('trip=');
  const entries = await page.evaluate(() => history.length);

  await page.reload();
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('heading')).toHaveText(title);
  expect(await page.evaluate(() => history.length)).toBe(entries);
  expect(await page.evaluate(() => location.search)).toBe('?debug=1');

  // following survives the reload too (it starts once the vehicle is drawn)
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  await panel.getByRole('button', { name: /follow/i }).click();
  await expect.poll(() => page.evaluate(() => location.hash)).toContain('follow=1');
  await page.reload();
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('button', { name: /follow/i })).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => location.hash)).toContain('follow=1');

  // closing the panel removes the trip from the URL; back/forward and edits apply
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => location.hash)).not.toContain('trip=');
});

test('editing the hash moves the map and opens or closes the trip', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const id = await page.evaluate(() => (window as any).__lemanlive.vehicles()[0].id as string);
  const panel = tripPanel(page);

  await page.evaluate((i) => (location.hash = `#map=15.00/46.2000/6.1900/0/0&trip=${encodeURIComponent(i)}`), id);
  await expect(panel).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.zoom() as number)).toBeCloseTo(15, 1);

  await page.evaluate(() => (location.hash = '#map=13.00/46.2000/6.1900/0/0&trip=%E0%A4%A')); // malformed: no trip
  await expect(panel).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.zoom() as number)).toBeCloseTo(13, 1);
});

// A path of straight and curved parts, `len` metres long from (lon, lat), heading north then bending east.
const bendFrom = (lon: number, lat: number) => {
  const mDeg = 111195.0802;
  const kx = mDeg * Math.cos((lat * Math.PI) / 180);
  const pts: [number, number][] = [];
  for (let y = 0; y <= 300; y += 50) pts.push([lon, lat + y / mDeg]);
  for (let a = 5; a <= 90; a += 5) {
    const r = (a * Math.PI) / 180;
    pts.push([lon + (300 - 300 * Math.cos(r)) / kx, lat + (300 + 300 * Math.sin(r)) / mDeg]);
  }
  return pts;
};

const metres = (a: { lon: number; lat: number }, b: { lon: number; lat: number }) => {
  const kx = 111195.0802 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot((a.lon - b.lon) * kx, (a.lat - b.lat) * 111195.0802);
};

test('3D scene holds 20 fps in software WebGL', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 750 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  // the fixture's busiest point: where its vehicles are, with a handful of cars around it
  await page.evaluate(() => {
    const l = (window as any).__lemanlive;
    const v = l.vehicles()[0];
    l.camera({ lon: v.lon, lat: v.lat, zoom: 16.3 }); // models start at 16 (16.15 coming from shapes)
    l.setZoom(16.3);
  });
  await settled(page);
  expect(await page.evaluate(() => (window as any).__lemanlive.level())).toBe('models');
  await page.waitForTimeout(2500); // fixed on purpose: fps() averages the last 2 s of frames, so time is what is measured
  expect(await page.evaluate(() => (window as any).__lemanlive.fps() as number)).toBeGreaterThanOrEqual(20);
});

test('no vehicle jumps across zoom levels', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const where = await page.evaluate(() => {
    const v = (window as any).__lemanlive.vehicles()[0];
    return { lon: v.lon, lat: v.lat };
  });
  const path = bendFrom(where.lon, where.lat);
  const lens = { 'syn-bus': 150, 'syn-train': 300, 'syn-near': 12 }; // metres along the path; syn-near stands by the path's end
  await page.evaluate(
    ([p, mids]) => {
      const l = (window as any).__lemanlive;
      l.inject({ id: 'syn-bus', mode: 'bus', category: 'B', line: '3', operator: 'TPG', path: p, mid: mids['syn-bus'] });
      l.inject({ id: 'syn-train', mode: 'rail', category: 'IC', line: 'IC5', operator: 'SBB', path: p, mid: mids['syn-train'] });
      // a long train whose middle is 12 m from the start of its leg: the cars must be clamped inside the leg
      l.inject({ id: 'syn-near', mode: 'rail', category: 'IC', line: 'IC1', operator: 'SBB', path: p, mid: mids['syn-near'] });
    },
    [path, lens] as const,
  );
  const ids = Object.keys(lens);
  // the camera centre, captured once: the fixture vehicle moves, and the camera must not follow it between probes
  const centre = where;
  const probe = async (zoom: number) => {
    await page.evaluate(([c, z]) => (window as any).__lemanlive.camera({ ...c, zoom: z }), [centre, zoom] as const);
    await settled(page);
    return page.evaluate((list) => {
      const l = (window as any).__lemanlive;
      return { level: l.level() as string, pts: list.map((id) => l.drawnPoint(id) as { lon: number; lat: number }) };
    }, ids);
  };
  // each threshold up and down; the hysteresis band 11.85..12.15 and 15.85..16.15 keeps the level it had
  const steps: [number, string][] = [
    [11.5, 'dots'], [11.9, 'dots'], [12.2, 'shapes'], [11.9, 'shapes'], [11.8, 'dots'], [12.2, 'shapes'],
    [15.9, 'shapes'], [16.3, 'models'], [15.9, 'models'], [15.8, 'shapes'], [16.3, 'models'], [12.2, 'shapes'],
  ];
  let base: { lon: number; lat: number }[] | undefined;
  for (const [z, level] of steps) {
    const r = await probe(z);
    expect(r.level, `level at ${z}`).toBe(level);
    base ??= r.pts;
    r.pts.forEach((pt, i) => {
      expect(pt, `${ids[i]} drawn at ${z}`).toBeTruthy();
      expect(metres(pt, base![i]), `${ids[i]} moved at zoom ${z} (${level})`).toBeLessThan(1);
    });
  }
});

test('the level switch never drops or doubles a vehicle', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const where = await page.evaluate(() => {
    const v = (window as any).__lemanlive.vehicles()[0];
    return { lon: v.lon, lat: v.lat };
  });
  await page.evaluate(
    ([p]) => {
      const l = (window as any).__lemanlive;
      l.inject({ id: 'syn-train', mode: 'rail', category: 'IC', line: 'IC5', operator: 'SBB', path: p, mid: 250 });
      l.camera({ lon: l.vehicles()[0].lon, lat: l.vehicles()[0].lat, zoom: 11 });
    },
    [bendFrom(where.lon, where.lat)] as const,
  );
  // sweep the zoom up and down in 0.05 steps, a frame apart; read what each frame's layers drew
  const samples = await page.evaluate(async () => {
    const l = (window as any).__lemanlive;
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const zs: number[] = [];
    for (let z = 11; z <= 17; z += 0.05) zs.push(z);
    for (let z = 17; z >= 11; z -= 0.05) zs.push(z);
    const out: { z: number; level: string; dots: number; shapes: number; models: number; vehicles: number; cars: number }[] = [];
    for (const z of zs) {
      l.setZoom(z);
      await frame();
      const d = l.drawn() as Record<string, number>;
      const models = Object.entries(d).reduce((n, [k, v]) => n + (k.startsWith('car-') ? v : 0), 0);
      // what should be on screen: every vehicle of the drawn frame once (the fixture's and the injected train), every car once
      const vs = l.vehicles() as { dims: { cars: number } }[];
      const vehicles = vs.length;
      const cars = vs.reduce((n, v) => n + v.dims.cars, 0);
      out.push({ z, level: l.level(), dots: d.glow ?? 0, shapes: d.shapes ?? 0, models, vehicles, cars });
    }
    return out;
  });
  const kinds = (s: (typeof samples)[number]) => [s.dots, s.shapes, s.models].filter((n) => n > 0).length;
  expect(samples.filter((s) => kinds(s) !== 1)).toEqual([]);
  expect(new Set(samples.map((s) => s.level))).toEqual(new Set(['dots', 'shapes', 'models']));
  // the layers match the level the frame reports, with every vehicle (dots, shapes) or every car (models) exactly once
  expect(samples.filter((s) => (s.level === 'dots' ? s.dots !== s.vehicles : s.level === 'shapes' ? s.shapes !== s.vehicles : s.models !== s.cars))).toEqual([]);
});

test('a pending follow from a link is cancelled by the user taking the map', async ({ page }) => {
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const id = await page.evaluate(() => (window as any).__lemanlive.vehicles()[0].id as string);

  // the trip's detail is slow, so the link's follow is still pending while the user pans
  await page.route('**/api/trips/*', async (route) => {
    await new Promise((r) => setTimeout(r, 3000));
    await route.continue();
  });
  await page.goto('about:blank'); // a hash-only goto would not reload
  await page.goto(`${baseURL}/?debug=1#map=11.50/46.2000/6.1900/-15/50&trip=${encodeURIComponent(id)}&follow=1`);
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible();
  expect(await page.evaluate(() => location.hash)).toContain('follow=1');

  await page.mouse.move(400, 300);
  await page.mouse.down();
  await page.mouse.move(300, 250, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => location.hash)).not.toContain('follow=');

  const panel = tripPanel(page);
  await expect(panel.getByRole('heading')).not.toHaveText('Trip', { timeout: 10_000 });
  const before = await page.evaluate(() => location.hash);
  await page.waitForTimeout(2500); // fixed on purpose: asserts that nothing changes over time
  expect(await page.evaluate(() => location.hash)).toBe(before);
  await expect(panel.getByRole('button', { name: /follow/i })).toHaveAttribute('aria-pressed', 'false');
});

test('clicking the vehicle a link selected cancels the link\'s pending follow', async ({ page }) => {
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const id = await page.evaluate(() => (window as any).__lemanlive.vehicles()[0].id as string);
  // the detail is slow, so the follow is still pending when the user clicks the selected vehicle
  await page.route('**/api/trips/*', async (route) => {
    await new Promise((r) => setTimeout(r, 3000));
    await route.continue();
  });
  await page.goto('about:blank');
  await page.goto(`${baseURL}/?debug=1#trip=${encodeURIComponent(id)}&follow=1`);
  await expect
    .poll(() => page.evaluate((i) => (window as any).__lemanlive.screenPoint(i), id), { timeout: 30_000 })
    .not.toBeNull();
  expect(await page.evaluate(() => location.hash)).toContain('follow=1');
  await still(page);
  const p = await page.evaluate((i) => (window as any).__lemanlive.screenPoint(i) as { x: number; y: number }, id);
  await page.mouse.click(p.x, p.y);
  await expect.poll(() => page.evaluate(() => location.hash)).not.toContain('follow=');
  expect(await page.evaluate(() => new URLSearchParams(location.hash.slice(1)).get('trip'))).toBe(id);
  await expect(tripPanel(page).getByRole('heading')).not.toHaveText('Trip', { timeout: 10_000 });
  await expect(tripPanel(page).getByRole('button', { name: /follow/i })).toHaveAttribute('aria-pressed', 'false');
});

test('a trip restored on load does not take focus; a click does', async ({ page }) => {
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const id = await page.evaluate(() => (window as any).__lemanlive.vehicles()[0].id as string);
  await page.goto('about:blank'); // a hash-only goto would not reload
  await page.goto(`${baseURL}/?debug=1#trip=${encodeURIComponent(id)}`);
  const panel = tripPanel(page);
  await expect(panel.getByRole('heading')).not.toHaveText('Trip');
  expect(await page.evaluate(() => !!document.activeElement?.closest('.drawer'))).toBe(false);

  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.screenPoint((window as any).__lemanlive.vehicles()[0]?.id)?.x ?? -1))
    .toBeGreaterThan(60);
  await still(page);
  const point = await page.evaluate(() => {
    const l = (window as any).__lemanlive;
    for (const v of l.vehicles()) {
      const p = l.screenPoint(v.id);
      if (p && p.x > 60 && p.x < window.innerWidth - 400 && p.y > 60 && p.y < window.innerHeight - 100) return p;
    }
    return null;
  });
  expect(point).not.toBeNull();
  await page.mouse.click(point!.x, point!.y);
  await expect(panel.getByRole('heading')).toBeFocused();
});

// Measurement only (E2E_PERF=1): 300 moving 3D vehicles at zoom 16.3 (models from 16); prints layer count, fps and JS heap growth.
test('perf: 300 moving models at zoom 16.3', async ({ page }) => {
  test.skip(!process.env.E2E_PERF, 'measurement run only');
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1100, height: 750 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  await page.evaluate(() => {
    const l = (window as any).__lemanlive;
    const c = { lon: 6.14, lat: 46.2 };
    const mDeg = 111195.0802;
    const kx = mDeg * Math.cos((c.lat * Math.PI) / 180);
    const kinds = [
      { mode: 'rail', category: 'IC', operator: 'SBB' },
      { mode: 'rail', category: 'S', operator: 'Léman Express' },
      { mode: 'tram', category: 'T', operator: 'TPG' },
      { mode: 'bus', category: 'B', operator: 'TPG' },
      { mode: 'boat', category: 'BAT', operator: 'CGN' },
    ];
    for (let i = 0; i < 300; i++) {
      const row = Math.floor(i / 10);
      const col = i % 10;
      const x = -1500 + col * 320;
      const y = -1000 + row * 70;
      const k = kinds[i % kinds.length];
      l.inject({
        id: `perf-${i}`, ...k, line: String(i),
        path: [[c.lon + x / kx, c.lat + y / mDeg], [c.lon + (x + 300) / kx, c.lat + y / mDeg]],
        mid: 150, speed: 12,
      });
    }
    l.camera({ ...c, zoom: 16.3 });
  });
  await page.waitForTimeout(4000); // warm up: shaders, buffers, tiles (time is the thing measured here)
  // heap sampled every 50 ms for 10 s: the net change, and the sum of the rises (roughly what was allocated between collections)
  const r = await page.evaluate(async () => {
    const l = (window as any).__lemanlive;
    const heap = () => (performance as any).memory.usedJSHeapSize as number;
    const h0 = heap();
    let prev = h0;
    let rises = 0;
    const t0 = performance.now();
    while (performance.now() - t0 < 10_000) {
      await new Promise((res) => setTimeout(res, 50));
      const h = heap();
      if (h > prev) rises += h - prev;
      prev = h;
    }
    const secs = (performance.now() - t0) / 1000;
    const d = l.drawn() as Record<string, number>;
    return { net: (prev - h0) / secs, rises: rises / secs, fps: l.fps() as number, level: l.level(), layers: Object.keys(d).length, drawn: d };
  });
  console.log(`PERF level=${r.level} layers=${r.layers} fps=${r.fps.toFixed(1)} heapNet=${(r.net / 1024).toFixed(1)} KiB/s heapRises=${(r.rises / 1024).toFixed(1)} KiB/s drawn=${JSON.stringify(r.drawn)}`);
  expect(r.level).toBe('models');
});

// Screenshots for review only (E2E_SHOTS=1; E2E_SHOT_PREFIX names them, default "final-").
test('screenshots: trains day and night, mixed liveries, parallel tracks at 16.2 and 15.8, shapes at 13', async ({ page }) => {
  test.skip(!process.env.E2E_SHOTS, 'screenshot run only');
  const prefix = process.env.E2E_SHOT_PREFIX ?? 'final-';
  const shot = async (name: string) => {
    await settled(page);
    await snap(page, `cache/screenshots/${prefix}${name}.png`);
  };
  await page.setViewportSize({ width: 1100, height: 750 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const c = { lon: 6.1426, lat: 46.2102 }; // by Genève station
  const kx = 111195.0802 * Math.cos((c.lat * Math.PI) / 180);
  const mDeg = 111195.0802;
  await page.evaluate(([c, kx, mDeg]) => {
    const l = (window as any).__lemanlive;
    const row = (n: number, len = 300) => {
      const y = c.lat + (n * 14) / mDeg;
      return [[c.lon, y], [c.lon + len / kx, y]];
    };
    l.inject({ id: 'f-sbb', mode: 'rail', category: 'IC', line: 'IC1', operator: 'SBB', path: row(0), mid: 150 });
    l.inject({ id: 'f-tpg', mode: 'tram', category: 'T', line: '12', operator: 'TPG', path: row(1), mid: 150 });
    l.inject({ id: 'f-lex', mode: 'rail', category: 'S', line: 'L2', operator: 'Léman Express', path: row(2), mid: 150 });
    l.inject({ id: 'f-sncf', mode: 'rail', category: 'TER', line: 'TER', operator: 'SNCF', path: row(3), mid: 150 });
    l.inject({ id: 'f-white', mode: 'bus', category: 'B', line: 'Zürich', color: '#f4f4f4', path: row(4), mid: 150 });
  }, [c, kx, mDeg] as const);
  const close = { lon: c.lon + 200 / kx, lat: c.lat + 28 / mDeg, zoom: 18, pitch: 55, bearing: 330 };
  await page.evaluate((o) => (window as any).__lemanlive.camera(o), close);
  await page.evaluate(() => (window as any).__lemanlive.setTime('2026-12-02T11:30:00+01:00'));
  await shot('mixed-day');
  await page.evaluate(() => (window as any).__lemanlive.setTime('2026-12-02T23:00:00+01:00'));
  await shot('mixed-night');
  const train = { lon: c.lon + 230 / kx, lat: c.lat, zoom: 18.6, pitch: 55, bearing: 330 };
  await page.evaluate((o) => (window as any).__lemanlive.camera(o), train);
  await page.evaluate(() => (window as any).__lemanlive.setTime('2026-12-02T11:30:00+01:00'));
  await shot('train-day');
  await page.evaluate(() => (window as any).__lemanlive.setTime('2026-12-02T18:30:00+01:00'));
  await shot('train-night');

  // two long-distance trains on parallel tracks 5 m apart, at zoom 16.2 (models) and 15.8 (shapes), pitched, daytime
  const p0 = { lon: c.lon + 0.01, lat: c.lat - 0.01 };
  await page.evaluate(([p, kx, mDeg]) => {
    const l = (window as any).__lemanlive;
    const track = (dy: number) => [[p.lon, p.lat + dy / mDeg], [p.lon + 600 / kx, p.lat + dy / mDeg]];
    l.inject({ id: 'f-par-a', mode: 'rail', category: 'IC', line: 'IC5', operator: 'SBB', path: track(0), mid: 250 });
    l.inject({ id: 'f-par-b', mode: 'rail', category: 'RE', line: 'RE33', operator: 'SBB', path: track(5), mid: 350 });
    l.setTime('2026-12-02T11:30:00+01:00');
    l.camera({ lon: p.lon + 300 / kx, lat: p.lat, zoom: 16.2, pitch: 45, bearing: 20 });
  }, [p0, kx, mDeg] as const);
  await shot('z16-parallel');
  await page.evaluate(() => (window as any).__lemanlive.setZoom(15.8));
  await shot('z155-shapes');

  // shapes at zoom 13: a dense, slightly noisy curve with a few vehicles on it
  const p1 = { lon: c.lon - 0.02, lat: c.lat + 0.01 };
  await page.evaluate(([p, kx, mDeg]) => {
    const l = (window as any).__lemanlive;
    const curve: number[][] = [];
    let seed = 3;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
    for (let s = 0; s <= 1500; s++) {
      const a = s / 1000; // radians along a 1 km radius
      curve.push([p.lon + (1000 * Math.sin(a) + 0.3 * rand()) / kx, p.lat + (1000 - 1000 * Math.cos(a) + 0.3 * rand()) / mDeg]);
    }
    l.inject({ id: 'f-s-ic', mode: 'rail', category: 'IC', line: 'IC1', operator: 'SBB', path: curve, mid: 300 });
    l.inject({ id: 'f-s-re', mode: 'rail', category: 'RE', line: 'RE', operator: 'SBB', path: curve, mid: 800 });
    l.inject({ id: 'f-s-tram', mode: 'tram', category: 'T', line: '15', operator: 'TPG', path: curve, mid: 1200 });
    l.camera({ lon: p.lon + 700 / kx, lat: p.lat + 250 / mDeg, zoom: 13, pitch: 0, bearing: 0 });
  }, [p1, kx, mDeg] as const);
  await shot('shapes-z13');
});

test('clicking a vehicle label opens its trip, even far from the vehicle', async ({ page }) => {
  await page.goto(`${baseURL}/?debug=1`);
  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  await page.evaluate(() => (window as any).__lemanlive.freeze(true));
  const id = await page.evaluate(() => (window as any).__lemanlive.vehicles()[0].id as string);
  await page.evaluate((i) => (window as any).__lemanlive.jumpTo(i, 14), id);
  type Box = { line: string; id: string; x0: number; y0: number; x1: number; y1: number };
  await expect
    .poll(() => page.evaluate((i) => ((window as any).__lemanlive.labelBoxes() as Box[]).some((b) => b.id === i), id), { timeout: 10_000 })
    .toBe(true);
  await page.evaluate(() => (window as any).__lemanlive.settled());
  const { box, at } = await page.evaluate((i) => {
    const l = (window as any).__lemanlive;
    return { box: (l.labelBoxes() as Box[]).find((b) => b.id === i)!, at: l.screenPoint(i) as { x: number; y: number } };
  }, id);
  // the label's top right corner: further from the vehicle than the pick radius
  const click = { x: box.x1 - 1, y: box.y0 + 1 };
  expect(Math.hypot(click.x - at.x, click.y - at.y)).toBeGreaterThan(20);
  await page.mouse.click(click.x, click.y);
  await expect(tripPanel(page)).toBeVisible();
});
