import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { repo, startFixtureServer, STYLE } from './fixture';

let baseURL = '';
let stop = () => {};
test.beforeAll(async () => ({ baseURL, stop } = await startFixtureServer()));
test.afterAll(() => stop());
test.beforeEach(async ({ page }) => {
  if (!process.env.E2E_REMOTE_STYLE) await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ json: STYLE }));
});

type Rgb = [number, number, number];
const settled = (page: Page) => page.evaluate(() => (window as any).__lemanlive.settled());
const shot = (page: Page, name: string) => page.screenshot({ path: path.join(repo, 'cache/screenshots/real', name) });

/** The pixels of a screenshot, decoded in the page: `at(x, y)` and a count of pixels in a box satisfying a test on [r, g, b]. */
async function pixels(page: Page) {
  const png = (await page.screenshot()).toString('base64');
  return page.evaluateHandle(async (b64) => {
    const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = c.getContext('2d')!;
    ctx.drawImage(bmp, 0, 0);
    return ctx.getImageData(0, 0, bmp.width, bmp.height);
  }, png);
}
const colourAt = (page: Page, img: Awaited<ReturnType<typeof pixels>>, x: number, y: number) =>
  img.evaluate((d, [x, y]) => Array.from(d.data.slice((y * d.width + x) * 4, (y * d.width + x) * 4 + 3)), [x, y] as const) as Promise<Rgb>;
/** Share of the pixels of a box within `tol` (per channel) of `want`. */
const shareNear = (img: Awaited<ReturnType<typeof pixels>>, box: { x: number; y: number; w: number; h: number }, want: Rgb, tol: number) =>
  img.evaluate(
    (d, [b, want, tol]) => {
      let near = 0;
      let n = 0;
      for (let y = b.y; y < b.y + b.h; y++)
        for (let x = b.x; x < b.x + b.w; x++) {
          const i = (y * d.width + x) * 4;
          n++;
          if (Math.abs(d.data[i] - want[0]) <= tol && Math.abs(d.data[i + 1] - want[1]) <= tol && Math.abs(d.data[i + 2] - want[2]) <= tol) near++;
        }
      return near / n;
    },
    [box, want, tol] as const,
  );

for (const [w, h, name] of [
  [375, 800, 'mobile'],
  [1400, 900, 'desktop'],
] as const) {
  test(`follow at ${name}: no stray rectangle on the map and a ring of its intended pixel size`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: h });
    await page.goto(`${baseURL}/?debug=1`);
    await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
    const id = await page.evaluate(() => (window as any).__lemanlive.vehicles()[0].id as string);
    await page.evaluate(([i, z]) => (window as any).__lemanlive.jumpTo(i, z), [id, 17] as const);
    await page.evaluate(() => (window as any).__lemanlive.freeze(true));
    await settled(page);
    expect(await page.evaluate(() => (window as any).__lemanlive.level())).toBe('models');

    // the basemap with nothing selected: its background colour, from a corner clear of every control
    const bare = await pixels(page);
    const bg = await colourAt(page, bare, Math.round(w / 2), 6);

    const p = await page.evaluate((i) => {
      const l = (window as any).__lemanlive;
      const c = l.cands().filter((x: any) => x.id === i)[0];
      return c ?? l.screenPoint(i);
    }, id);
    await page.mouse.click(p.x, p.y);
    const panel = page.getByRole('region').filter({ has: page.getByRole('button', { name: 'Follow' }) });
    await expect(panel).toBeVisible();
    await panel.getByRole('button', { name: 'Follow' }).click();
    await expect(panel.getByRole('button', { name: 'Follow' })).toHaveAttribute('aria-pressed', 'true');
    await page.waitForTimeout(1500); // the ease is over and the camera has followed for a while
    await settled(page);

    const box = (await panel.boundingBox())!;
    const on = await pixels(page);
    // where the stray rectangle was: the panel's box mirrored about the middle of the viewport, and a strip near the top
    const mirrored = { x: Math.round(box.x), y: Math.round(h - box.y - box.height), w: Math.round(box.width), h: Math.round(box.height) };
    for (const area of [mirrored, { x: Math.round(w * 0.3), y: 30, w: Math.round(w * 0.4), h: 60 }]) {
      // the vehicle and its ring cover a few pixels at most; the rest is the basemap
      expect(await shareNear(on, area, bg, 6), JSON.stringify(area)).toBeGreaterThan(0.9);
    }
    expect(await shareNear(on, mirrored, [12, 15, 22], 3), 'the page background (--color-map-bg) must not show through the map').toBeLessThan(0.01);

    // the ring: a constant pixel size, centred on the vehicle
    const ring = await page.evaluate(() => (window as any).__lemanlive.ring() as { radiusPx: number; lon: number; lat: number });
    expect(ring.radiusPx).toBe(16);
    const at = await page.evaluate((r) => (window as any).__lemanlive.project(r.lon, r.lat) as { x: number; y: number }, ring);
    // walk right, then left, from the centre to the first near-white pixel: the ring's stroke (2 px wide)
    const edge = (dir: 1 | -1) =>
      on.evaluate(
        (d, [cx, cy, dir]) => {
          for (let r = 4; r < 120; r++) {
            const x = Math.round(cx + dir * r);
            const i = (Math.round(cy) * d.width + x) * 4;
            if (d.data[i] > 225 && d.data[i + 1] > 225 && d.data[i + 2] > 225) return r;
          }
          return -1;
        },
        [at.x, at.y, dir] as const,
      );
    for (const dir of [1, -1] as const) expect(Math.abs((await edge(dir)) - ring.radiusPx)).toBeLessThanOrEqual(3);
    await shot(page, `fix-follow-${name}.png`);
  });
}

// One vehicle of each mode and network on parallel rows, seen as shapes and as 3D models by day and by night.
test('one colour per mode and network at shapes and models levels, day and night', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  const c = await page.evaluate(() => {
    const v = (window as any).__lemanlive.vehicles()[0];
    return { lon: v.lon, lat: v.lat };
  });
  const kx = 111195.0802 * Math.cos((c.lat * Math.PI) / 180);
  const place = (gap: number) =>
    page.evaluate(
      ([c, kx, gap]) => {
        const l = (window as any).__lemanlive;
        const specs = [
          { id: 'c-ic', mode: 'rail', category: 'IC', line: 'IC1', operator: 'SBB' },
          { id: 'c-lex', mode: 'rail', category: 'R', line: 'RL4', operator: 'SBB' },
          { id: 'c-ter', mode: 'rail', category: 'TER', line: 'C13', operator: 'SNCF' },
          { id: 'c-tram', mode: 'tram', category: 'T', line: '15', operator: 'TPG' },
          { id: 'c-bus', mode: 'bus', category: 'B', line: '3', operator: 'TPG' },
          { id: 'c-metro', mode: 'metro', category: 'M', line: 'm2', operator: 'TL' },
          { id: 'c-boat', mode: 'boat', category: '', line: 'M1', operator: 'Mouettes' },
          { id: 'c-funi', mode: 'funicular', category: 'F', line: 'F1', operator: 'x' },
          { id: 'c-line', mode: 'bus', category: 'B', line: '9', operator: 'TPG', color: '#1b6ec2' },
        ];
        specs.forEach((s, n) => {
          const y = c.lat + (60 + n * gap) / 111195.0802;
          l.inject({ ...s, path: [[c.lon, y], [c.lon + 260 / kx, y]], mid: 130 });
        });
        return specs.length;
      },
      [c, kx, gap] as const,
    );
  const look = async (gap: number, zoom: number, pitch: number, iso: string, name: string) => {
    const rows = await place(gap);
    await page.evaluate(
      ([c, kx, rows, gap, zoom, pitch, iso]) => {
        const l = (window as any).__lemanlive;
        l.setTime(iso);
        l.camera({ lon: c.lon + 130 / kx, lat: c.lat + (60 + ((rows - 1) * gap) / 2) / 111195.0802, zoom, pitch });
      },
      [c, kx, rows, gap, zoom, pitch, iso] as const,
    );
    await settled(page);
    await shot(page, name);
  };
  await look(55, 15.2, 0, '2026-12-02T11:30:00+01:00', 'fix-colours-shapes.png');
  expect(await page.evaluate(() => (window as any).__lemanlive.level())).toBe('shapes');
  await look(20, 17.3, 35, '2026-12-02T11:30:00+01:00', 'fix-colours-models-day.png');
  expect(await page.evaluate(() => (window as any).__lemanlive.level())).toBe('models');
  await look(20, 17.3, 35, '2026-12-02T23:00:00+01:00', 'fix-colours-models-night.png');
});
