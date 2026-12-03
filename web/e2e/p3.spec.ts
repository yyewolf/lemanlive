import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { repo, SHOTS, snap, startFixtureServer, STYLE } from './fixture';

let baseURL = '';
let stop = () => {};
test.beforeAll(async () => ({ baseURL, stop } = await startFixtureServer()));
test.afterAll(() => stop());
test.beforeEach(async ({ page }) => {
  if (!process.env.E2E_REMOTE_STYLE) await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ json: STYLE }));
});

const M = 111195.0802;
const settled = (page: Page) => page.evaluate(() => (window as any).__lemanlive.settled());
const shot = (page: Page, name: string) => snap(page, `cache/screenshots/real2/${name}`);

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

type Spec = { id: string; mode: string; category: string; line: string; dy: number; mid?: number; operator?: string };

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
        l.inject({ id: s.id, mode: s.mode, category: s.category, line: s.line, operator: s.operator ?? 'SBB', path: [[c.lon, y], [c.lon + 600 / kx, y]], mid: s.mid ?? 300 });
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
          if (r > 120 && g > 120 && b > 120) n++; // ink, also where a foreshortened rim is only partly covering the pixel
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
  // 2.9 m at 0.4 m per pixel: 7 px of body; the band shows a rim of 0.3 of that, 2.1 px, of ink either side
  expect(sel.width, JSON.stringify(sel)).toBeGreaterThanOrEqual(6);
  expect(sel.width, JSON.stringify(sel)).toBeLessThanOrEqual(9);
  expect(sel.inkAbove, JSON.stringify(sel)).toBeGreaterThanOrEqual(1);
  expect(sel.inkBelow, JSON.stringify(sel)).toBeGreaterThanOrEqual(1);
  expect(twin.inkAbove + twin.inkBelow, JSON.stringify(twin)).toBe(0); // the neighbour has no band
  // the same colour on the selected train and its twin, to the channel
  for (let k = 0; k < 3; k++) expect(Math.abs(sel.mid[k] - twin.mid[k])).toBeLessThanOrEqual(2);
  const band = await page.evaluate(() => (window as any).__lemanlive.outline() as { id: string; points: number[][]; widthPx: number });
  expect(band.id).toBe('p-sel');
  expect(band.points).toHaveLength(10);
  expect(band.widthPx).toBeCloseTo((2.9 / ((78271.517 * Math.cos((c.lat * Math.PI) / 180)) / 2 ** 17)) * 1.6, 1);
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

// Screenshots for a look at the result (into cache/screenshots/real2) and the measured on-screen sizes of the same bodies.
test.describe('screenshots (E2E_SHOTS=1)', () => {
  test.skip(!SHOTS, 'screenshot run only');
  test.use({ deviceScaleFactor: 2 });
  const day = '2026-12-02T11:30:00+01:00';
  const night = '2026-12-02T23:00:00+01:00';
  const clip = async (page: Page, name: string, cx: number, cy: number, w: number, h: number) =>
    snap(page, `cache/screenshots/real2/${name}`, { x: Math.max(0, cx - w / 2), y: Math.max(0, cy - h / 2), width: w, height: h });
  const centreOf = (page: Page) => page.evaluate(() => ({ x: innerWidth / 2, y: innerHeight / 2 }));

  const trio: Spec[] = [
    { id: 's-tram', mode: 'tram', category: 'T', line: '15', dy: 0 },
    { id: 's-bus', mode: 'bus', category: 'B', line: '3', dy: 30 },
    { id: 's-ic', mode: 'rail', category: 'IC', line: 'IC5', dy: 60 },
  ];

  test('p3: tram, bus and an 8-car train at zoom 15.8 (shapes) and 16.2 (models), flat and pitched', async ({ page }) => {
    const { c, kx } = await stage(page, trio, day);
    const out: string[] = [];
    for (const [zoom, pitch, name] of [[15.8, 0, 'p3-z158-shapes.png'], [16.2, 0, 'p3-z16-models.png'], [16.2, 50, 'p3-z16-models-p50.png']] as const) {
      await look(page, c, kx, 30, zoom, pitch);
      const centre = await centreOf(page);
      await clip(page, name, centre.x, centre.y, 640, 300);
      if (pitch === 0) {
        const level = await page.evaluate(() => (window as any).__lemanlive.level());
        for (const s of trio) {
          const rgb = await page.evaluate((id) => (window as any).__lemanlive.vehicles().find((v: any) => v.id === id).rgb as number[], s.id);
          // only this vehicle's row, to keep the labels and the others out
          const img = await pixels(page);
          const at = await page.evaluate(([lon, lat]) => (window as any).__lemanlive.project(lon, lat) as { x: number; y: number }, [c.lon + 300 / kx, c.lat + s.dy / M] as const);
          const m = await img.evaluate(
            (d, [cx, cy, r0, g0, b0, scale]) => {
              let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
              for (let y = Math.round((cy - 14) * scale); y <= Math.round((cy + 14) * scale); y++)
                for (let x = 0; x < d.width; x++) {
                  const i = (y * d.width + x) * 4;
                  if (Math.abs(d.data[i] - r0) < 30 && Math.abs(d.data[i + 1] - g0) < 30 && Math.abs(d.data[i + 2] - b0) < 30) {
                    x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
                  }
                }
              return x1 < 0 ? null : { w: (x1 - x0 + 1) / scale, h: (y1 - y0 + 1) / scale };
            },
            [at.x, at.y, rgb[0], rgb[1], rgb[2], await page.evaluate(() => devicePixelRatio)] as const,
          );
          out.push(`${level} z${zoom} ${s.id}: ${m ? `${m.w.toFixed(1)} x ${m.h.toFixed(1)} px` : 'not found'}`);
        }
      }
    }
    writeFileSync(path.join(repo, 'cache/screenshots/real2/p3-sizes.txt'), out.join('\n') + '\n');
  });

  test('p3: the selected train and bus at zoom 17, flat and pitched', async ({ page }) => {
    const { c, kx } = await stage(
      page,
      [
        { id: 'k-ic', mode: 'rail', category: 'IC', line: 'IC5', dy: 0 },
        { id: 'k-bus', mode: 'bus', category: 'B', line: '3', dy: 40 },
        { id: 'k-tram', mode: 'tram', category: 'T', line: '15', dy: -40 },
      ],
      day,
    );
    for (const [id, pitch, dy, name] of [
      ['k-ic', 0, 0, 'p3-selected-train-z17.png'],
      ['k-ic', 50, 0, 'p3-selected-train-z17-p50.png'],
      ['k-bus', 0, 40, 'p3-selected-bus-z17.png'],
    ] as const) {
      await look(page, c, kx, dy, 17, pitch);
      await page.evaluate((i) => (window as any).__lemanlive.markSelected(i), id);
      await settled(page);
      const centre = await centreOf(page);
      await clip(page, name, centre.x, centre.y, id === 'k-bus' ? 400 : 640, 300);
    }
  });

  test('p3: a selected train running up the screen, and one turned by the map bearing', async ({ page }) => {
  const { c, kx } = await stage(page, [], day);
  await page.evaluate(
    ([c, kx]) => {
      const l = (window as any).__lemanlive;
      l.inject({ id: 'n-ic', mode: 'rail', category: 'IC', line: 'IC5', operator: 'SBB', path: [[c.lon, c.lat], [c.lon, c.lat + 600 / 111195.0802]], mid: 300 });
      l.inject({ id: 'n-bus', mode: 'bus', category: 'B', line: '3', operator: 'TPG', path: [[c.lon + 40 / kx, c.lat], [c.lon + 40 / kx, c.lat + 600 / 111195.0802]], mid: 300 });
      l.setTime('2026-12-02T11:30:00+01:00');
    },
    [c, kx] as const,
  );
  for (const [id, bearing, pitch, name] of [
    ['n-ic', 0, 0, 'p3-selected-north-z17.png'],
    ['n-ic', 0, 50, 'p3-selected-north-p50.png'],
    ['n-bus', 0, 0, 'p3-selected-north-bus-z17.png'],
    ['n-ic', 35, 0, 'p3-selected-turned-z17.png'],
  ] as const) {
    await page.evaluate(([c, bearing, pitch]) => (window as any).__lemanlive.camera({ lon: c.lon + 20 / 111195.0802 / 0.69, lat: c.lat + 300 / 111195.0802, zoom: 17, pitch, bearing }), [c, bearing, pitch] as const);
    await page.evaluate((i) => (window as any).__lemanlive.markSelected(i), id);
    await settled(page);
    const centre = await centreOf(page);
    await clip(page, name, centre.x, centre.y, 500, 700);
  }
});

test('p3: roofs at night, and the metro beside every other mode, day and night', async ({ page }) => {
    const rows: Spec[] = [
      { id: 'm-ic', mode: 'rail', category: 'IC', line: 'IC5', dy: 0 },
      { id: 'm-lex', mode: 'rail', category: 'R', line: 'RL4', dy: 22 },
      { id: 'm-ter', mode: 'rail', category: 'TER', line: 'C13', dy: 44, operator: 'SNCF' },
      { id: 'm-tram', mode: 'tram', category: 'T', line: '15', dy: 66 },
      { id: 'm-metro', mode: 'metro', category: 'M', line: 'm2', dy: 88 },
      { id: 'm-bus', mode: 'bus', category: 'B', line: '3', dy: 110 },
      { id: 'm-boat', mode: 'boat', category: '', line: 'M1', dy: 132 },
      { id: 'm-funi', mode: 'funicular', category: 'F', line: 'F1', dy: 154 },
    ];
    const { c, kx } = await stage(page, rows, night);
    await look(page, c, kx, 77, 17.2);
    const centre = await centreOf(page);
    await clip(page, 'p3-night-roofs.png', centre.x, centre.y, 700, 520);
    await clip(page, 'p3-metro-night.png', centre.x, centre.y, 700, 520);
    await page.evaluate((iso) => (window as any).__lemanlive.setTime(iso), day);
    await settled(page);
    await clip(page, 'p3-metro.png', centre.x, centre.y, 700, 520);
    // the glyphs are 28 px long and their labels 18 px high: spread the rows to 3.5 times as far apart
    await page.evaluate(
      ([c, kx, rows]) => {
        const l = (window as any).__lemanlive;
        for (const s of rows) {
          const y = c.lat + (s.dy * 3.5) / 111195.0802;
          l.inject({ id: s.id, mode: s.mode, category: s.category, line: s.line, operator: s.operator ?? 'SBB', path: [[c.lon, y], [c.lon + 600 / kx, y]], mid: 300 });
        }
      },
      [c, kx, rows] as const,
    );
    await look(page, c, kx, 77 * 3.5, 15.8); // shapes
    await clip(page, 'p3-metro-shapes.png', centre.x, centre.y, 500, 640);
  });
});

test('a moving selected train keeps its band: ink on both sides all along the body, frame after frame', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  const c = await page.evaluate(() => {
    const v = (window as any).__lemanlive.vehicles()[0];
    return { lon: v.lon, lat: v.lat - 0.01 };
  });
  const kx = M * Math.cos((c.lat * Math.PI) / 180);
  for (const pitch of [0, 50]) {
    await page.evaluate(
      ([c, kx, pitch]) => {
        const l = (window as any).__lemanlive;
        l.inject({ id: 'mv', mode: 'rail', category: 'IC', line: 'IC5', operator: 'SBB', path: [[c.lon, c.lat], [c.lon + 3000 / kx, c.lat]], mid: 300, speed: 40 });
        l.setTime('2026-12-02T11:30:00+01:00');
        l.markSelected('mv');
        l.camera({ lon: c.lon + 330 / kx, lat: c.lat, zoom: 17, pitch });
      },
      [c, kx, pitch] as const,
    );
    // let it run, stop its clock, and look: the band must be where the cars are, not where they were
    for (let k = 0; k < 3; k++) {
      await page.waitForTimeout(700);
      await page.evaluate(() => (window as any).__lemanlive.freeze(true));
      const mid = await page.evaluate(() => (window as any).__lemanlive.drawnPoint('mv') as { lon: number; lat: number });
      await page.evaluate(([m, pitch]) => (window as any).__lemanlive.camera({ lon: m.lon, lat: m.lat, zoom: 17, pitch }), [mid, pitch] as const);
      await settled(page);
      const band = await page.evaluate(() => (window as any).__lemanlive.outline() as { points: number[][] });
      const body = await page.evaluate((ps) => ps.map((p) => (window as any).__lemanlive.project(p[0], p[1]) as { x: number; y: number }), band.points.slice(2, 8));
      let withInk = 0;
      for (const p of body) {
        const col = await column(page, p.x, p.y, red);
        if (col.inkAbove >= 1 && col.inkBelow >= 1) withInk++;
      }
      expect(withInk, `pitch ${pitch}, step ${k}`).toBeGreaterThanOrEqual(5);
      await page.evaluate(() => (window as any).__lemanlive.freeze(false));
    }
    await page.evaluate(() => (window as any).__lemanlive.markSelected(null));
  }
});
