import { expect, test, type Page } from '@playwright/test';
import { SHOTS, snap, startFixtureServer, STYLE } from './fixture';

let baseURL = '';
let stop = () => {};
test.beforeAll(async () => ({ baseURL, stop } = await startFixtureServer()));
test.afterAll(() => stop());

/** A solid-colour JPEG with a little noise (over 2 KB, which the IGN protocol takes for a photograph), made in the page. */
async function jpeg(page: Page, rgb: string): Promise<Buffer> {
  const b64 = await page.evaluate(async (c) => {
    const cv = new OffscreenCanvas(256, 256);
    const ctx = cv.getContext('2d')!;
    ctx.fillStyle = c;
    ctx.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 600; i++) {
      ctx.fillStyle = `rgb(${(i * 37) % 255}, ${(i * 91) % 255}, ${(i * 53) % 255})`;
      ctx.fillRect((i * 29) % 250, (i * 71) % 250, 4, 4);
    }
    const buf = new Uint8Array(await (await cv.convertToBlob({ type: 'image/jpeg', quality: 0.9 })).arrayBuffer());
    let s = '';
    for (const x of buf) s += String.fromCharCode(x);
    return btoa(s);
  }, rgb);
  return Buffer.from(b64, 'base64');
}

const hits = { swiss: 0, ign: 0 };
test.beforeEach(async ({ page }) => {
  hits.swiss = hits.ign = 0;
  if (!process.env.E2E_REMOTE_STYLE) await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ json: STYLE }));
  await page.goto('about:blank');
  const [swiss, ign] = [await jpeg(page, '#3c6e3c'), await jpeg(page, '#6e5a3c')];
  await page.route('https://wmts.geo.admin.ch/**', (route) => (hits.swiss++, route.fulfill({ contentType: 'image/jpeg', body: swiss })));
  await page.route('https://data.geopf.fr/**', (route) => (hits.ign++, route.fulfill({ contentType: 'image/jpeg', body: ign })));
});

type Hook = { basemap: string; swisstopo: string; ign: string; hidden: number };
const state = (page: Page) => page.evaluate(() => (window as any).__lemanlive.basemap() as Hook);
const attribution = (page: Page) => page.locator('.maplibregl-ctrl-attrib');
const toggle = (page: Page) => page.getByRole('button', { name: 'Aerial' });
const open = async (page: Page) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect(toggle(page)).toBeVisible();
  await page.evaluate(() => (window as any).__lemanlive.settled());
};

test('dark by default: the imagery is not drawn and not credited', async ({ page }) => {
  await open(page);
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false');
  const s = await state(page);
  expect(s.basemap).toBe('dark');
  expect(['absent', 'none']).toContain(s.swisstopo);
  expect(['absent', 'none']).toContain(s.ign);
  await expect(attribution(page)).not.toContainText('swisstopo');
  expect(hits).toEqual({ swiss: 0, ign: 0 });
});

test('the toggle shows both layers and their credits; reload keeps it; pressing again restores dark', async ({ page }) => {
  await open(page);
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => state(page)).toMatchObject({ basemap: 'aerial', swisstopo: 'visible', ign: 'visible' });
  await expect(attribution(page)).toContainText('swisstopo');
  await expect(attribution(page)).toContainText('IGN');
  expect((await state(page)).hidden).toBeGreaterThanOrEqual(1); // the style's fills are hidden
  await page.evaluate(() => (window as any).__lemanlive.settled());
  expect(hits.swiss).toBeGreaterThan(0);
  expect(hits.ign).toBeGreaterThan(0);

  await page.reload();
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => state(page)).toMatchObject({ basemap: 'aerial', swisstopo: 'visible', ign: 'visible' });
  await expect(attribution(page)).toContainText('swisstopo');

  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => state(page)).toMatchObject({ basemap: 'dark', swisstopo: 'none', ign: 'none', hidden: 0 });
  await expect(attribution(page)).not.toContainText('swisstopo');
  await expect(attribution(page)).not.toContainText('IGN');
  await expect(attribution(page)).toContainText('OpenStreetMap');
});

test('with storage unavailable the toggle still switches, and nothing throws', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      get() {
        throw new DOMException('denied', 'SecurityError');
      },
    });
  });
  await open(page);
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => state(page)).toMatchObject({ swisstopo: 'visible' });
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false');
  expect(errors).toEqual([]);
});

test('IGN answering 404 (outside France) raises no error and swisstopo stays on', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    // the browser's own line for a 404 is not ours to silence
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  await page.route('https://data.geopf.fr/**', (route) => route.fulfill({ status: 404, body: 'not found' }));
  await open(page);
  await toggle(page).click();
  await expect.poll(() => state(page)).toMatchObject({ swisstopo: 'visible', ign: 'visible' });
  await page.evaluate(() => (window as any).__lemanlive.settled());
  await page.evaluate(() => (window as any).__lemanlive.camera({ lon: 6.19, lat: 46.2, zoom: 15 }));
  await page.evaluate(() => (window as any).__lemanlive.settled());
  expect(errors).toEqual([]);
  expect(hits.swiss).toBeGreaterThan(0);
});

test('keyboard: Tab reaches the toggle and Space presses it', async ({ page }) => {
  await open(page);
  let focused = false;
  for (let i = 0; i < 20 && !focused; i++) {
    await page.keyboard.press('Tab');
    focused = await toggle(page).evaluate((el) => el === document.activeElement);
  }
  expect(focused).toBe(true);
  await page.keyboard.press('Space');
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Space');
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false');
});

test('aerial at zoom 13 and 17 with vehicles', async ({ page }) => {
  test.skip(!SHOTS, 'screenshots only with E2E_SHOTS=1');
  await open(page);
  await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  const id = await page.evaluate(() => (window as any).__lemanlive.vehicles()[0].id as string);
  await page.evaluate(() => (window as any).__lemanlive.freeze(true));
  await toggle(page).click();
  for (const z of [13, 17]) {
    await page.evaluate(([i, zoom]) => (window as any).__lemanlive.jumpTo(i, zoom), [id, z] as const);
    await page.evaluate(() => (window as any).__lemanlive.settled());
    await snap(page, `cache/screenshots/aerial/aerial-z${z}.png`);
  }
});
