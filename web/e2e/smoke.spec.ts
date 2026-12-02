import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';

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

  execFileSync('make', ['build'], { cwd: repo, stdio: 'inherit' });

  const port = await freePort();
  baseURL = `http://127.0.0.1:${port}`;
  const workdir = path.join(tmp, 'work'); // not the repo, so its .env is not loaded
  mkdirSync(workdir);
  server = spawn(path.join(repo, 'bin/lemanlive'), [], {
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

test('shows live vehicles and the timetable-only pill', async ({ page }) => {
  await page.goto(`${baseURL}/?debug=1`);
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible();

  await expect
    .poll(() => page.evaluate(() => (window as any).__lemanlive.vehicles().length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  await expect(page.getByRole('button', { name: 'Timetable only' })).toBeVisible();

  // the status sheet opens and closes from the keyboard
  await page.getByRole('button', { name: 'Timetable only' }).click();
  await expect(page.getByText('Vehicle positions are estimated from timetables and reported delays.')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});
