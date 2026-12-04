import { deflateSync } from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';
import { snap, startFixtureServer, STYLE } from './fixture';

let baseURL = '';
let stop = () => {};
test.beforeAll(async () => ({ baseURL, stop } = await startFixtureServer()));
test.afterAll(() => stop());

// The ground of this suite: a ramp rising to the east, 20 km up per degree of longitude (a 26 % slope at this latitude),
// 400 m at 6.10 E and never below the sea.
const heightAt = (lon: number) => Math.max(0, 400 + (lon - 6.1) * 20000);

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  let c = 0xffffffff;
  for (const b of body) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE((c ^ 0xffffffff) >>> 0, body.length + 4);
  return out;
}

/** The elevation tile z/x/y of the ramp as a PNG in the terrarium encoding (metres + 32768 = 256 R + G + B / 256). */
function demTile(z: number, x: number): Buffer {
  const N = 64;
  const row = Buffer.alloc(1 + N * 3); // filter byte 0, then RGB
  for (let px = 0; px < N; px++) {
    const v = heightAt(((x + (px + 0.5) / N) / 2 ** z) * 360 - 180) + 32768;
    row[1 + px * 3] = Math.floor(v / 256);
    row[2 + px * 3] = Math.floor(v) % 256;
    row[3 + px * 3] = Math.floor((v % 1) * 256);
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(N, 0);
  head.writeUInt32BE(N, 4);
  head.set([8, 2, 0, 0, 0], 8); // 8 bits, RGB
  const rows = Buffer.concat(Array.from({ length: N }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

let demHits = 0;
test.beforeEach(async ({ page }) => {
  demHits = 0;
  await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ json: STYLE }));
  await page.route('https://tiles.mapterhorn.com/**', (route) => {
    demHits++;
    const [z, x] = new URL(route.request().url()).pathname.split('/').slice(1).map((s) => parseInt(s, 10));
    return route.fulfill({ contentType: 'image/png', body: demTile(z, x) });
  });
});

type Hook = { on: boolean; shaded: boolean };
const relief = (page: Page) => page.evaluate(() => (window as any).__lemanlive.relief() as Hook);
const groundAt = (page: Page, lon: number, lat: number) => page.evaluate(([lon, lat]) => (window as any).__lemanlive.groundAt(lon, lat) as number, [lon, lat]);
const toggle = (page: Page) => page.getByRole('button', { name: 'Relief' });
const settled = (page: Page) => page.evaluate(() => (window as any).__lemanlive.settled());
const open = async (page: Page) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect(toggle(page)).toBeVisible();
};

const LAT = 46.2;
/** A red train standing at `lon` on a north-south path, the camera pitched and looking at a point 0.02 degrees west of it. */
async function stage(page: Page, lon: number) {
  await page.evaluate(
    ([lon, lat]) => {
      const l = (window as any).__lemanlive;
      l.setTime('2026-12-02T11:30:00+01:00');
      l.freeze(true);
      l.inject({ id: 'up', mode: 'rail', category: 'IC', line: 'IC 1', operator: 'SBB', color: 'FF0000', path: [[lon, lat - 0.01], [lon, lat + 0.01]], mid: 1100 });
      l.camera({ lon: lon - 0.02, lat, zoom: 13, pitch: 60, bearing: 0 });
    },
    [lon, LAT],
  );
  await settled(page);
}

/** The middle of the red pixels within `r` px of a screen point (the train's body; the fixture's own train is red too), and how many there are. */
async function redNear(page: Page, at: { x: number; y: number }, r: number) {
  const png = (await page.screenshot()).toString('base64');
  return page.evaluate(async ([b64, at, r]) => {
    const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = c.getContext('2d')!;
    ctx.drawImage(bmp, 0, 0);
    const d = ctx.getImageData(0, 0, bmp.width, bmp.height);
    let n = 0, sx = 0, sy = 0;
    for (let y = 0; y < d.height; y++)
      for (let x = 0; x < d.width; x++) {
        const i = (y * d.width + x) * 4;
        if (Math.hypot(x - at.x, y - at.y) <= r && d.data[i] > 200 && d.data[i + 1] < 70 && d.data[i + 2] < 70) (n++, (sx += x), (sy += y));
      }
    return { n, x: sx / n, y: sy / n };
  }, [png, at, r] as const);
}

/** How far the middle of the train's body is from `at`; 99 while it is not drawn there. */
const offBy = async (page: Page, at: { x: number; y: number }) => {
  const r = await redNear(page, at, 40);
  return r.n > 20 ? Math.hypot(r.x - at.x, r.y - at.y) : 99;
};

const drawn = (page: Page) =>
  page.evaluate(() => {
    const l = (window as any).__lemanlive;
    const v = l.vehicles().find((x: { id: string }) => x.id === 'up');
    const box = l.labelBoxes().find((b: { id: string }) => b.id === 'up');
    return { at: l.project(v.lon, v.lat) as { x: number; y: number }, lon: v.lon as number, lat: v.lat as number, label: box && { x: (box.x0 + box.x1) / 2, y: (box.y0 + box.y1) / 2 } };
  });

test('relief is on by default: the ground has the height of the elevation tiles, which are credited', async ({ page }) => {
  await open(page);
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => relief(page)).toEqual({ on: true, shaded: true });
  for (const lon of [6.1, 6.15, 6.2]) await expect.poll(() => groundAt(page, lon, LAT), { timeout: 20_000 }).toBeCloseTo(heightAt(lon), -1);
  expect(demHits).toBeGreaterThan(0);
  await expect(page.locator('.maplibregl-ctrl-attrib')).toContainText('Mapterhorn');
});

test('a vehicle and its label sit on the ground, 400 m above the point the camera looks at', async ({ page }) => {
  await open(page);
  const lon = 6.17;
  await stage(page, lon);
  await expect.poll(() => groundAt(page, lon, LAT), { timeout: 20_000 }).toBeCloseTo(heightAt(lon), -1);
  await expect.poll(() => groundAt(page, lon - 0.02, LAT), { timeout: 20_000 }).toBeCloseTo(heightAt(lon - 0.02), -1);
  await settled(page);
  const d = await drawn(page);
  // the map's own answer for the ground point under the train, and where a flat map would put that point
  const flatAt = { x: 550 + 0.02 * ((512 * 2 ** 13) / 360), y: 400 };
  expect(Math.hypot(d.at.x - flatAt.x, d.at.y - flatAt.y)).toBeGreaterThan(20); // the slope moves it well away
  // software WebGL draws a pitched surface slowly, and a screenshot waits for a frame
  await expect.poll(() => offBy(page, d.at), { timeout: 60_000 }).toBeLessThan(3);
  expect((await redNear(page, flatAt, 12)).n).toBe(0);
  await snap(page, 'cache/screenshots/relief/slope.png');
  // the label is thinned and placed with the same ground: centred over the train
  expect(d.label).toBeTruthy();
  expect(Math.abs(d.label!.x - d.at.x)).toBeLessThan(1.5);
  expect(d.at.y - d.label!.y).toBeGreaterThan(5);
  expect(d.at.y - d.label!.y).toBeLessThan(40);
  // and a click there selects it
  await page.mouse.click(d.at.x, d.at.y);
  await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.ring()?.id)).toBe('up');
});

test('the toggle makes the map flat again, without the shading, and the choice is remembered', async ({ page }) => {
  await open(page);
  await expect.poll(() => relief(page)).toEqual({ on: true, shaded: true });
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false');
  expect(await relief(page)).toEqual({ on: false, shaded: false });
  expect(await groundAt(page, 6.2, LAT)).toBe(0);
  await stage(page, 6.17);
  const d = await drawn(page);
  expect(d.at.x).toBeCloseTo(550 + 0.02 * ((512 * 2 ** 13) / 360), 0);
  await expect.poll(() => offBy(page, d.at), { timeout: 60_000 }).toBeLessThan(3);

  demHits = 0;
  await page.reload();
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false');
  await settled(page);
  expect(await relief(page)).toEqual({ on: false, shaded: false });
  expect(demHits).toBe(0); // a flat map fetches no elevation
  await expect(page.locator('.maplibregl-ctrl-attrib')).not.toContainText('Mapterhorn');
  await toggle(page).click();
  await expect.poll(() => relief(page)).toEqual({ on: true, shaded: true });
});

test('over the aerial imagery the relief stays and the shading goes: the photograph has its own shadows', async ({ page }) => {
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  await page.route('https://wmts.geo.admin.ch/**', (r) => r.fulfill({ contentType: 'image/png', body: pixel }));
  await page.route('https://data.geopf.fr/**', (r) => r.fulfill({ contentType: 'image/png', body: pixel }));
  await open(page);
  await expect.poll(() => relief(page)).toEqual({ on: true, shaded: true });
  await page.getByRole('button', { name: 'Aerial' }).click();
  await expect.poll(() => relief(page)).toEqual({ on: true, shaded: false });
  await page.getByRole('button', { name: 'Aerial' }).click();
  await expect.poll(() => relief(page)).toEqual({ on: true, shaded: true });
});
