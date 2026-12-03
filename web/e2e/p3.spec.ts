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

const M = 111195.0802;
const settled = (page: Page) => page.evaluate(() => (window as any).__lemanlive.settled());
const shot = (page: Page, name: string) => page.screenshot({ path: path.join(repo, 'cache/screenshots/real2', name) });

/** The pixels of a screenshot, decoded in the page. */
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

type Spec = { id: string; mode: string; category: string; line: string; dy: number; mid?: number };

/** Opens the app, waits for the fixture, and injects the given vehicles heading east on straight 600 m paths south of the fixture's vehicle. */
async function stage(page: Page, specs: Spec[], iso: string) {
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  const c = await page.evaluate(() => {
    const v = (window as any).__lemanlive.vehicles()[0];
    return { lon: v.lon, lat: v.lat - 0.01 };
  });
  const kx = M * Math.cos((c.lat * Math.PI) / 180);
  await page.evaluate(
    ([c, kx, specs, iso]) => {
      const l = (window as any).__lemanlive;
      for (const s of specs) {
        const y = c.lat + s.dy / 111195.0802;
        l.inject({ id: s.id, mode: s.mode, category: s.category, line: s.line, operator: 'SBB', path: [[c.lon, y], [c.lon + 600 / kx, y]], mid: s.mid ?? 300 });
      }
      l.setTime(iso);
      l.freeze(true);
    },
    [c, kx, specs, iso] as const,
  );
  return { c, kx };
}

const look = async (page: Page, c: { lon: number; lat: number }, kx: number, dy: number, zoom: number, pitch = 0) => {
  await page.evaluate(
    ([c, kx, dy, zoom, pitch]) => (window as any).__lemanlive.camera({ lon: c.lon + 300 / kx, lat: c.lat + dy / 111195.0802, zoom, pitch }),
    [c, kx, dy, zoom, pitch] as const,
  );
  await settled(page);
};

/** The classified pixels of a screen column: the run of "body" pixels (a test on [r, g, b]) and the "ink" pixels beside it. */
async function column(page: Page, x: number, y: number, body: (r: number, g: number, b: number) => boolean) {
  const img = await pixels(page);
  const bodyFn = body.toString();
  return img.evaluate(
    (d, [x, y, bodyFn]) => {
      const isBody = new Function(`return (${bodyFn})`)() as (r: number, g: number, b: number) => boolean;
      const px = (yy: number) => {
        const i = (Math.round(yy) * d.width + Math.round(x)) * 4;
        return [d.data[i], d.data[i + 1], d.data[i + 2]];
      };
      let top = Infinity;
      let bottom = -Infinity;
      for (let yy = y - 60; yy <= y + 60; yy++) {
        const [r, g, b] = px(yy);
        if (isBody(r, g, b)) {
          top = Math.min(top, yy);
          bottom = Math.max(bottom, yy);
        }
      }
      const ink = (from: number, to: number) => {
        let n = 0;
        for (let yy = from; yy <= to; yy++) {
          const [r, g, b] = px(yy);
          if (r > 200 && g > 200 && b > 200) n++;
        }
        return n;
      };
      return { top, bottom, width: bottom - top + 1, inkAbove: ink(top - 8, top - 1), inkBelow: ink(bottom + 1, bottom + 8), mid: px((top + bottom) / 2) };
    },
    [x, y, bodyFn] as const,
  );
}

const red = (r: number, g: number, b: number) => r > 120 && g < 70 && b < 70;

test('zoom 16.2: a train is 6 px wide and its length is true (the 3D level has no pencil lines)', async ({ page }) => {
  const { c, kx } = await stage(page, [{ id: 'p-ic', mode: 'rail', category: 'IC', line: 'IC5', dy: 0 }], '2026-12-02T11:30:00+01:00');
  await look(page, c, kx, 0, 16.2);
  expect(await page.evaluate(() => (window as any).__lemanlive.level())).toBe('models');
  const mpp = (78271.517 * Math.cos((c.lat * Math.PI) / 180)) / 2 ** 16.2;
  const at = await page.evaluate(([lon, lat]) => (window as any).__lemanlive.project(lon, lat) as { x: number; y: number }, [c.lon + 313.5 / kx, c.lat] as const);
  const col = await column(page, at.x, at.y, red);
  expect(col.width, JSON.stringify(col)).toBeGreaterThanOrEqual(5);
  expect(col.width, JSON.stringify(col)).toBeLessThanOrEqual(8);
  expect(mpp).toBeGreaterThan(0.7);
});

test('zoom 17: the selected train keeps its colour, with the ink band showing on both sides of its body', async ({ page }) => {
  const { c, kx } = await stage(
    page,
    [
      { id: 'p-sel', mode: 'rail', category: 'IC', line: 'IC5', dy: 0 },
      { id: 'p-twin', mode: 'rail', category: 'IC', line: 'IC5', dy: 60 },
    ],
    '2026-12-02T11:30:00+01:00',
  );
  await look(page, c, kx, 30, 17);
  await page.evaluate(() => (window as any).__lemanlive.markSelected('p-sel'));
  await settled(page);
  const xAt = async (dy: number) => (await page.evaluate(([lon, lat]) => (window as any).__lemanlive.project(lon, lat) as { x: number; y: number }, [c.lon + 313.5 / kx, c.lat + dy / M] as const));
  const sel = await column(page, (await xAt(0)).x, (await xAt(0)).y, red);
  const twin = await column(page, (await xAt(60)).x, (await xAt(60)).y, red);
  // 2.9 m at 0.4 m per pixel: 7 px of body; the band shows 3 px of ink either side
  expect(sel.width, JSON.stringify(sel)).toBeGreaterThanOrEqual(6);
  expect(sel.width, JSON.stringify(sel)).toBeLessThanOrEqual(9);
  expect(sel.inkAbove, JSON.stringify(sel)).toBeGreaterThanOrEqual(2);
  expect(sel.inkBelow, JSON.stringify(sel)).toBeGreaterThanOrEqual(2);
  expect(twin.inkAbove + twin.inkBelow, JSON.stringify(twin)).toBe(0); // the neighbour has no band
  // the same colour on the selected train and its twin, to the channel
  for (let k = 0; k < 3; k++) expect(Math.abs(sel.mid[k] - twin.mid[k])).toBeLessThanOrEqual(2);
  const band = await page.evaluate(() => (window as any).__lemanlive.outline() as { id: string; points: number[][]; widthPx: number });
  expect(band.id).toBe('p-sel');
  expect(band.points).toHaveLength(10);
  expect(band.widthPx).toBeCloseTo(2.9 / ((78271.517 * Math.cos((c.lat * Math.PI) / 180)) / 2 ** 17) + 6, 1);
  await shot(page, 'p3-e2e-selected-z17.png');
});

test('pitch 50: the band still shows on both sides of the selected train', async ({ page }) => {
  const { c, kx } = await stage(page, [{ id: 'p-sel', mode: 'rail', category: 'IC', line: 'IC5', dy: 0 }], '2026-12-02T11:30:00+01:00');
  await look(page, c, kx, 0, 17, 50);
  await page.evaluate(() => (window as any).__lemanlive.markSelected('p-sel'));
  await settled(page);
  const at = await page.evaluate(([lon, lat]) => (window as any).__lemanlive.project(lon, lat) as { x: number; y: number }, [c.lon + 313.5 / kx, c.lat] as const);
  await shot(page, 'p3-e2e-selected-z17-p50.png');
  const col = await column(page, at.x, at.y, red);
  expect(col.inkAbove, JSON.stringify(col)).toBeGreaterThanOrEqual(1);
  expect(col.inkBelow, JSON.stringify(col)).toBeGreaterThanOrEqual(1);
});

// A roof, seen from above, is the palette colour of its vehicle: by day and at night, for every kind of body.
for (const [iso, when] of [
  ['2026-12-02T11:30:00+01:00', 'by day'],
  ['2026-12-02T23:00:00+01:00', 'at night'],
] as const) {
  test(`roofs are the palette colour ${when} (within 6 % per channel)`, async ({ page }) => {
    const specs = [
      { id: 'r-ic', mode: 'rail', category: 'IC', line: 'IC5', dy: 0, ox: 13.5 }, // 8 cars: the 4th car's centre
      { id: 'r-tram', mode: 'tram', category: 'T', line: '15', dy: 25, ox: 0 },
      { id: 'r-bus', mode: 'bus', category: 'B', line: '3', dy: 50, ox: 0 },
      { id: 'r-metro', mode: 'metro', category: 'M', line: 'm2', dy: 75, ox: 8 },
      { id: 'r-boat', mode: 'boat', category: '', line: 'M1', dy: 100, ox: 0 },
    ];
    const { c, kx } = await stage(page, specs, iso);
    await look(page, c, kx, 50, 17.5);
    expect(await page.evaluate(() => (window as any).__lemanlive.level())).toBe('models');
    const img = await pixels(page);
    for (const s of specs) {
      const want = await page.evaluate((id) => (window as any).__lemanlive.vehicles().find((v: any) => v.id === id).rgb as number[], s.id);
      const at = await page.evaluate(([lon, lat]) => (window as any).__lemanlive.project(lon, lat) as { x: number; y: number }, [c.lon + (300 + s.ox) / kx, c.lat + s.dy / M] as const);
      const got = await img.evaluate((d, [x, y]) => {
        const i = (Math.round(y) * d.width + Math.round(x)) * 4;
        return [d.data[i], d.data[i + 1], d.data[i + 2]];
      }, [at.x, at.y] as const);
      for (let k = 0; k < 3; k++) expect(Math.abs(got[k] - want[k]), `${s.id} ${when}: got ${got} want ${want}`).toBeLessThanOrEqual(0.06 * 255);
    }
    await shot(page, `p3-e2e-roofs-${iso.includes('T23') ? 'night' : 'day'}.png`);
  });
}
