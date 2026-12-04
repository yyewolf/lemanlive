import { expect, test, type Page } from '@playwright/test';
import { SHOTS, snap, startFixtureServer, STYLE, flat } from './fixture';

let baseURL = '';
let stop = () => {};
test.beforeAll(async () => ({ baseURL, stop } = await startFixtureServer()));
test.afterAll(() => stop());

/** A solid-colour JPEG, made in the page. `noise` adds some speckle (over 2 KB, which the IGN protocol takes for a photograph);
 *  `whiteLeft` makes the left half pure white, as IGN does where it has no photograph. */
async function jpeg(page: Page, rgb: string, { noise = true, whiteLeft = false } = {}): Promise<Buffer> {
  const b64 = await page.evaluate(async ([c, noise, whiteLeft]) => {
    const cv = new OffscreenCanvas(256, 256);
    const ctx = cv.getContext('2d')!;
    ctx.fillStyle = c as string;
    ctx.fillRect(0, 0, 256, 256);
    for (let i = 0; noise && i < 600; i++) {
      ctx.fillStyle = `rgb(${(i * 37) % 255}, ${(i * 91) % 255}, ${(i * 53) % 255})`;
      ctx.fillRect((i * 29) % 250, (i * 71) % 250, 4, 4);
    }
    if (whiteLeft) {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, 128, 256);
    }
    const buf = new Uint8Array(await (await cv.convertToBlob({ type: 'image/jpeg', quality: 0.9 })).arrayBuffer());
    let s = '';
    for (const x of buf) s += String.fromCharCode(x);
    return btoa(s);
  }, [rgb, noise, whiteLeft] as const);
  return Buffer.from(b64, 'base64');
}

const hits = { swiss: 0, ign: 0 };
test.beforeEach(async ({ page }) => {
  hits.swiss = hits.ign = 0;
  if (!process.env.E2E_REMOTE_STYLE) await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ json: STYLE }));
  await flat(page);
  if (process.env.E2E_REMOTE_IMAGERY) return; // the screenshot run looks at the real tiles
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
  let ign404 = 0;
  await page.route('https://data.geopf.fr/**', (route) => (ign404++, route.fulfill({ status: 404, body: 'not found' })));
  await open(page);
  await toggle(page).click();
  await expect.poll(() => state(page)).toMatchObject({ swisstopo: 'visible', ign: 'visible' });
  await page.evaluate(() => (window as any).__lemanlive.settled());
  await page.evaluate(() => (window as any).__lemanlive.camera({ lon: 6.19, lat: 46.2, zoom: 15 }));
  await page.evaluate(() => (window as any).__lemanlive.settled());
  expect(errors).toEqual([]);
  expect(ign404).toBeGreaterThan(0); // IGN really was asked, and answered 404
  expect(hits.swiss).toBeGreaterThan(0);
});

test('an IGN tile that is white on its left half lets swisstopo show through there', async ({ page }) => {
  const swiss = await jpeg(page, '#3c6e3c', { noise: false });
  const ign = await jpeg(page, '#6e5a3c', { whiteLeft: true });
  await page.route('https://wmts.geo.admin.ch/**', (route) => route.fulfill({ contentType: 'image/jpeg', body: swiss }));
  await page.route('https://data.geopf.fr/**', (route) => route.fulfill({ contentType: 'image/jpeg', body: ign }));
  await open(page);
  await toggle(page).click();
  // flat, north up, zoom 15: a tile is 256 CSS px, so its left half is 128 px wide on screen
  await page.evaluate(() => (window as any).__lemanlive.camera({ lon: 6.14, lat: 46.2, zoom: 15 }));
  await page.evaluate(() => (window as any).__lemanlive.settled());
  const p = await page.evaluate(() => {
    const l = (window as any).__lemanlive;
    const n = 2 ** 15;
    const tx = Math.floor(((6.14 + 180) / 360) * n);
    const ty = Math.floor(((1 - Math.asinh(Math.tan((46.2 * Math.PI) / 180)) / Math.PI) / 2) * n);
    const lon = (tx / n) * 360 - 180;
    const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n))) * 180) / Math.PI;
    return l.project(lon, lat) as { x: number; y: number }; // the tile's top-left corner on screen
  });
  const shot = (await page.screenshot()).toString('base64');
  const [left, right] = await page.evaluate(
    async ([b64, x, y]) => {
      const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const ctx = c.getContext('2d')!;
      ctx.drawImage(bmp, 0, 0);
      const px = (dx: number) => Array.from(ctx.getImageData(Math.round((x as number) + dx), Math.round((y as number) + 128), 1, 1).data.slice(0, 3));
      return [px(60), px(200)];
    },
    [shot, p.x, p.y] as const,
  );
  const near = (c: number[], want: number[]) => c.every((v, i) => Math.abs(v - want[i]) <= 14);
  expect(near(left, [60, 110, 60]), `left half is swisstopo's green, got ${left}`).toBe(true);
  expect(near(right, [60, 110, 60]), `right half is IGN's, got ${right}`).toBe(false);
  expect(left.every((v) => v < 250)).toBe(true); // not white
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
  test.skip(!SHOTS || !!process.env.E2E_REMOTE_IMAGERY, 'screenshots only with E2E_SHOTS=1');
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

// A look at the real imagery: E2E_SHOTS=1 E2E_REMOTE_STYLE=1 E2E_REMOTE_IMAGERY=1 (the hosts are not stubbed; needs the network).
test('real imagery at the border, a station, the snow, beyond France and the whole country', async ({ page }) => {
  test.skip(!SHOTS || !process.env.E2E_REMOTE_IMAGERY, 'real-imagery screenshots only with E2E_SHOTS=1 E2E_REMOTE_IMAGERY=1');
  test.setTimeout(300_000);
  await open(page);
  await toggle(page).click();
  const spots: [string, number, number, number][] = [
    ['border-z13', 46.2, 6.2, 13],
    ['border-z16', 46.193, 6.215, 16],
    ['cornavin-z17', 46.2102, 6.1424, 17],
    ['chamonix-z13', 45.88, 6.87, 13],
    ['milan-z13', 45.46, 9.19, 13],
    ['country-z7', 46.5, 6.0, 7],
  ];
  for (const [name, lat, lon, zoom] of spots) {
    await page.evaluate(([lo, la, z]) => (window as any).__lemanlive.camera({ lon: lo, lat: la, zoom: z }), [lon, lat, zoom] as const);
    await page.evaluate(() => (window as any).__lemanlive.settled());
    await page.waitForTimeout(1500);
    await snap(page, `cache/screenshots/aerial-real2/${name}.png`);
  }
});
