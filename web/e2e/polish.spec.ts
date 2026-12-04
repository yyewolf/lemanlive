import { expect, test, type Page } from '@playwright/test';
import { snap, startFixtureServer, STYLE, flat } from './fixture';

let baseURL = '';
let stop = () => {};
test.beforeAll(async () => ({ baseURL, stop } = await startFixtureServer()));
test.afterAll(() => stop());
test.beforeEach(async ({ page }) => {
  if (!process.env.E2E_REMOTE_STYLE) await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ json: STYLE }));
  await flat(page);
});

type Rgb = [number, number, number];
const settled = (page: Page) => page.evaluate(() => (window as any).__lemanlive.settled());
const shot = (page: Page, name: string) => snap(page, `cache/screenshots/real/${name}`);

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

for (const [w, h, name] of [
  [375, 800, 'mobile'],
  [1400, 900, 'desktop'],
] as const) {
  test(`follow at ${name}: the selection ring has its intended pixel radius and sits on the vehicle`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: h });
    await page.goto(`${baseURL}/?debug=1`);
    await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
    const id = await page.evaluate(() => (window as any).__lemanlive.vehicles()[0].id as string);
    await page.evaluate(([i, z]) => (window as any).__lemanlive.jumpTo(i, z), [id, 14] as const);
    await page.evaluate(() => (window as any).__lemanlive.freeze(true));
    await settled(page);
    expect(await page.evaluate(() => (window as any).__lemanlive.level())).toBe('shapes');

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

    const on = await pixels(page);
    // the ring: a constant pixel size, centred on the vehicle
    const ring = await page.evaluate(() => (window as any).__lemanlive.ring() as { radiusPx: number; lon: number; lat: number });
    const mode = await page.evaluate((i) => (window as any).__lemanlive.vehicles().find((v: any) => v.id === i).mode as string, id);
    expect(ring.radiusPx).toBe(({ rail: 28, tram: 22, boat: 24 } as Record<string, number>)[mode] / 2 + 4 || 12);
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
    await shot(page, `fix-follow-${name}.png`);
    for (const dir of [1, -1] as const) expect(Math.abs((await edge(dir)) - ring.radiusPx)).toBeLessThanOrEqual(3);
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

type Box = { line: string; id: string; x0: number; y0: number; x1: number; y1: number };
const boxes = (page: Page) => page.evaluate(() => (window as any).__lemanlive.labelBoxes() as Box[]);
const overlapping = (b: Box[]) => {
  const bad: string[] = [];
  for (let i = 0; i < b.length; i++)
    for (let j = i + 1; j < b.length; j++)
      if (b[i].x0 < b[j].x1 && b[j].x0 < b[i].x1 && b[i].y0 < b[j].y1 && b[j].y0 < b[i].y1) bad.push(`${b[i].line}/${b[j].line}`);
  return bad;
};

test('dense labels: 30 vehicles within 40 px show no overlapping labels, and the boxes follow the real projection', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  const c = await page.evaluate(() => {
    const v = (window as any).__lemanlive.vehicles()[0];
    return { lon: v.lon, lat: v.lat };
  });
  await page.evaluate((c) => {
    const l = (window as any).__lemanlive;
    const mDeg = 111195.0802;
    const kx = mDeg * Math.cos((c.lat * Math.PI) / 180);
    // the fixture's train is pulling out of Lancy-Pont-Rouge at this hour: held where it is, so that nothing moves
    // between the two looks at the labels below
    l.freeze(true);
    l.camera({ lon: c.lon, lat: c.lat, zoom: 15, pitch: 0 }); // 1.66 m per pixel: 40 px is 66 m
    let seed = 11;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const modes = [['rail', 'S', 'S'], ['tram', 'T', ''], ['bus', 'B', ''], ['bus', 'B', ''], ['metro', 'M', 'm']] as const;
    for (let i = 0; i < 30; i++) {
      const [mode, category, prefix] = modes[i % modes.length];
      const x = (rnd() - 0.5) * 66;
      const y = (rnd() - 0.5) * 66;
      l.inject({
        id: `dense-${i}`,
        mode,
        category,
        line: `${prefix}${10 + i}`,
        operator: 'TPG',
        path: [[c.lon + (x - 60) / kx, c.lat + y / mDeg], [c.lon + (x + 60) / kx, c.lat + y / mDeg]],
        mid: 60,
      });
    }
  }, c);
  await page.waitForTimeout(800); // longer than the hold: labels that lost have gone
  await settled(page);
  const shown = await boxes(page);
  expect(shown.length).toBeGreaterThanOrEqual(1);
  expect(shown.length).toBeLessThan(15);
  expect(overlapping(shown)).toEqual([]);
  // a rail label is among them: rail beats everything it overlaps
  expect(shown.some((b) => /^S\d+$/.test(b.line))).toBe(true);
  await shot(page, 'fix-labels-dense.png');

  // stable: the same labels a second later (nothing moves), and none overlaps
  await page.waitForTimeout(500);
  expect((await boxes(page)).map((b) => b.id).sort()).toEqual(shown.map((b) => b.id).sort());

  // pitched and turned: each box sits 18 px above where MapLibre puts its vehicle
  await page.evaluate((c) => (window as any).__lemanlive.camera({ lon: c.lon, lat: c.lat, zoom: 15, pitch: 55, bearing: 30 }), c);
  await page.waitForTimeout(600);
  await settled(page);
  const pitched = await boxes(page);
  expect(pitched.length).toBeGreaterThan(0);
  expect(overlapping(pitched)).toEqual([]);
  for (const b of pitched) {
    const p = await page.evaluate((id) => (window as any).__lemanlive.screenPoint(id) as { x: number; y: number }, b.id);
    expect(Math.abs((b.x0 + b.x1) / 2 - p.x)).toBeLessThan(1.5);
    expect(Math.abs((b.y0 + b.y1) / 2 + 18 - p.y)).toBeLessThan(1.5);
  }
});

test('labels keep their size on a pitched map: near the bottom the same as near the top', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  const c = await page.evaluate(() => {
    const v = (window as any).__lemanlive.vehicles()[0];
    return { lon: v.lon, lat: v.lat };
  });
  await page.evaluate((c) => {
    const l = (window as any).__lemanlive;
    const mDeg = 111195.0802;
    const kx = mDeg * Math.cos((c.lat * Math.PI) / 180);
    l.camera({ lon: c.lon, lat: c.lat, zoom: 15.2, pitch: 62, bearing: 0 });
    // rows of buses every 150 m from far ahead to close behind the centre; the same text "88" on all of them
    for (let i = 0; i < 9; i++) {
      const y = (i - 4) * 150;
      const x = ((i % 2) - 0.5) * 300;
      l.inject({ id: `row-${i}`, mode: 'rail', category: 'S', line: '88', operator: 'SBB', path: [[c.lon + (x - 30) / kx, c.lat + y / mDeg], [c.lon + (x + 30) / kx, c.lat + y / mDeg]], mid: 30 });
    }
  }, c);
  await page.waitForTimeout(500);
  await settled(page);
  await shot(page, 'fix-labels-pitched.png');
  const shown = (await boxes(page)).filter((b) => b.line === '88').sort((a, b) => a.y0 - b.y0);
  expect(shown.length).toBeGreaterThanOrEqual(6);
  expect(shown[shown.length - 1].y0 - shown[0].y0).toBeGreaterThan(300); // from the far end to the near end of the view
  // the ink pixels (the digits) of each label: the same width and height from the top to the bottom of the screen
  const img = await pixels(page);
  const sizes: { w: number; h: number }[] = [];
  for (const b of shown) {
    const cx = Math.round((b.x0 + b.x1) / 2);
    const cy = Math.round((b.y0 + b.y1) / 2);
    const s = await img.evaluate(
      (d, [cx, cy]) => {
        let x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1;
        for (let y = cy - 8; y <= cy + 8; y++)
          for (let x = cx - 14; x <= cx + 14; x++) {
            const i = (y * d.width + x) * 4;
            if (d.data[i] > 170 && d.data[i + 1] > 170 && d.data[i + 2] > 170) {
              x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
            }
          }
        return { w: x1 - x0 + 1, h: y1 - y0 + 1 };
      },
      [cx, cy] as const,
    );
    sizes.push(s);
  }
  const usable = sizes.filter((s) => s.w > 3);
  expect(usable.length).toBeGreaterThanOrEqual(5);
  const ws = usable.map((s) => s.w);
  const hs = usable.map((s) => s.h);
  expect(Math.max(...ws) - Math.min(...ws), JSON.stringify(sizes)).toBeLessThanOrEqual(1);
  expect(Math.max(...hs) - Math.min(...hs), JSON.stringify(sizes)).toBeLessThanOrEqual(1);
});

test('mobile stop list: mid-route, the first row is the next stop, earlier stops are folded, scrolling stays in the panel', async ({ page }) => {
  // the fixture trip, given eight stops ten minutes apart that put the fake clock (08:10) between the fifth and the sixth
  await page.route('**/api/trips/*', async (route) => {
    const res = await route.fetch();
    const d = await res.json();
    const names = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel'];
    d.stops = names.map((_, k) => {
      const t = 7 * 3600 + 25 * 60 + k * 600;
      return [t, t, k * 1000];
    });
    d.stopList = names.map((name) => ({ name }));
    d.delays = null;
    await route.fulfill({ response: res, json: d });
  });
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto(`${baseURL}/?debug=1`);
  await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  const id = await page.evaluate(() => (window as any).__lemanlive.vehicles()[0].id as string);
  await page.evaluate(([i, z]) => (window as any).__lemanlive.jumpTo(i, z), [id, 14] as const);
  await page.evaluate(() => (window as any).__lemanlive.freeze(true));
  await settled(page);
  const p = await page.evaluate((i) => (window as any).__lemanlive.screenPoint(i), id);
  await page.mouse.click(p.x, p.y);
  const panel = page.getByRole('region').filter({ has: page.getByRole('button', { name: 'Follow' }) });
  await expect(panel.getByRole('listitem')).toHaveCount(3); // Foxtrot, Golf, Hotel
  const rows = panel.getByRole('listitem');
  await expect(rows.first()).toContainText('Foxtrot');
  await expect(rows.first()).toHaveClass(/next/);
  // the control that unfolds the earlier stops sits above the first row
  const control = panel.getByRole('button', { name: 'Show earlier stops' });
  expect((await control.boundingBox())!.y).toBeLessThan((await rows.first().boundingBox())!.y);
  await shot(page, 'fix-panel-mobile-fixture.png');

  await control.click();
  await expect(rows).toHaveCount(8);
  const camera = () => page.evaluate((i) => (window as any).__lemanlive.screenPoint(i) as { x: number; y: number }, id);
  const before = await camera();
  const body = panel.locator('.body');
  const box = (await body.boundingBox())!;
  await page.mouse.move(box.x + 100, box.y + 100);
  await page.mouse.wheel(0, 400);
  await expect.poll(() => body.evaluate((e) => e.scrollTop)).toBeGreaterThan(0);
  const after = await camera();
  expect(Math.hypot(after.x - before.x, after.y - before.y)).toBeLessThan(0.5); // the map did not move
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

// Symbols (dots and flat shapes) keep one size on screen at any pitch; the ring around the selected one encloses it with room.
for (const [level, zoom, mode] of [
  ['dots', 11.2, 'rail'],
  ['shapes', 13, 'rail'],
] as const) {
  test(`pitch 55: ${level} are the same size near the top and the bottom, the ring clears them, the selected label clears the ring`, async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 800 });
    await page.goto(`${baseURL}/?debug=1`);
    await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
    const c = await page.evaluate(() => {
      const v = (window as any).__lemanlive.vehicles()[0];
      return { lon: v.lon, lat: v.lat };
    });
    // one vehicle placed (by bisection on the real projection) near the top and one near the bottom, heading east
    await page.evaluate(
      ([c, zoom, mode]) => {
        const l = (window as any).__lemanlive;
        const mDeg = 111195.0802;
        const kx = mDeg * Math.cos((c.lat * Math.PI) / 180);
        l.camera({ lon: c.lon, lat: c.lat, zoom, pitch: 55, bearing: 0 });
        const placeAt = (id: string, targetY: number, sign: number) => {
          let lo = 0;
          let hi = 200000;
          for (let i = 0; i < 40; i++) {
            const m = (lo + hi) / 2;
            const y = l.project(c.lon, c.lat + (sign * m) / mDeg).y;
            if (sign > 0 ? y > targetY : y < targetY) lo = m;
            else hi = m;
          }
          const y = c.lat + (sign * lo) / mDeg;
          l.inject({ id, mode, category: 'S', line: 'S9', operator: 'SBB', path: [[c.lon - 200 / kx, y], [c.lon + 200 / kx, y]], mid: 200 });
        };
        placeAt('sym-top', 140, 1);
        placeAt('sym-bot', 640, -1);
        l.freeze(true);
      },
      [c, zoom, mode] as const,
    );
    await settled(page);
    expect(await page.evaluate(() => (window as any).__lemanlive.level())).toBe(level);

    const measured: { w: number; reach: number; ring: number; textHigh: number; textLow: number }[] = [];
    for (const id of ['sym-top', 'sym-bot']) {
      const at = await page.evaluate((i) => (window as any).__lemanlive.screenPoint(i) as { x: number; y: number }, id);
      await page.mouse.click(at.x, at.y);
      await expect.poll(() => page.evaluate(() => (window as any).__lemanlive.ring()?.id ?? '')).toBe(id);
      const ring = await page.evaluate(() => (window as any).__lemanlive.ring() as { radiusPx: number; lon: number; lat: number });
      const lat = (await page.evaluate((r) => (window as any).__lemanlive.project(r.lon, r.lat) as { x: number; y: number }, ring));
      expect(Math.hypot(lat.x - at.x, lat.y - at.y)).toBeLessThan(3);
      await page.waitForTimeout(400);
      await settled(page);
      const img = await pixels(page);
      const m = await img.evaluate(
        (d, [cx, cy]) => {
          const at = (x: number, y: number) => {
            const i = (Math.round(y) * d.width + Math.round(x)) * 4;
            return [d.data[i], d.data[i + 1], d.data[i + 2]];
          };
          // the vehicle: red core pixels (the glow and the basemap are far dimmer)
          let x0 = 1e9, x1 = -1e9, reach = 0;
          for (let y = cy - 24; y <= cy + 24; y++)
            for (let x = cx - 40; x <= cx + 40; x++) {
              const [r, g, b] = at(x, y);
              if (r > 120 && r - g > 70 && r - b > 70) {
                x0 = Math.min(x0, x);
                x1 = Math.max(x1, x);
                reach = Math.max(reach, Math.hypot(x - cx, y - cy));
              }
            }
          // the ring: first near-white pixel walking right and left along the row, beyond the vehicle's reach
          const edge = (dir: number) => {
            for (let r = 3; r < 60; r++) {
              const [rr, g, b] = at(cx + dir * r, cy);
              if (rr > 225 && g > 225 && b > 225) return r;
            }
            return -1;
          };
          // the label's ink: rows above the ring near the middle; it must be there and not lower, where it would sit unmoved
          const ink = (from: number, to: number) => {
            let n = 0;
            for (let y = cy + from; y <= cy + to; y++)
              for (let x = cx - 4; x <= cx + 4; x++) {
                const [r, g, b] = at(x, y);
                if (r > 200 && g > 200 && b > 200) n++;
              }
            return n;
          };
          return { w: x1 - x0 + 1, reach, ring: Math.min(edge(1), edge(-1)), textHigh: ink(-34, -23), textLow: ink(-16, -9) };
        },
        [at.x, at.y] as const,
      );
      measured.push(m);
      // the selected label's box does not touch the ring's circle
      if (level === 'shapes') {
        const box = (await boxes(page)).find((b) => b.id === id)!;
        expect(box, 'the selected label is shown').toBeTruthy();
        const nx = Math.max(box.x0, Math.min(lat.x, box.x1));
        const ny = Math.max(box.y0, Math.min(lat.y, box.y1));
        expect(Math.hypot(nx - lat.x, ny - lat.y)).toBeGreaterThan(ring.radiusPx);
      }
      if (id === 'sym-bot') await shot(page, `fix-ring-pitched-${level}.png`);
    }
    const [top, bot] = measured;
    if (level === 'shapes') {
      // 28 px long glyph, heading east
      expect(Math.abs(top.w - bot.w), JSON.stringify(measured)).toBeLessThanOrEqual(1);
      expect(top.w).toBeGreaterThan(24);
      expect(top.w).toBeLessThan(32);
    } else {
      expect(Math.abs(top.w - bot.w), JSON.stringify(measured)).toBeLessThanOrEqual(1);
      expect(top.w).toBeGreaterThan(10);
    }
    for (const m of measured) {
      expect(m.ring, JSON.stringify(measured)).toBeGreaterThan(0);
      expect(m.ring - m.reach, JSON.stringify(measured)).toBeGreaterThanOrEqual(2); // clearance between glyph and ring
      if (level === 'shapes') {
        expect(m.textHigh, 'label drawn at the selected offset').toBeGreaterThan(0);
        expect(m.textLow, 'and not left at the normal offset').toBe(0);
      }
    }
  });
}
