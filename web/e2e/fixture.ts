import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const repo = path.resolve(import.meta.dirname, '../..');

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

/** The Go binary global-setup built, serving the mini fixture feed; `stop` ends it. */
export async function startFixtureServer(): Promise<{ baseURL: string; stop: () => void }> {
  const tmp = mkdtempSync(path.join(tmpdir(), 'lemanlive-e2e-'));
  const zip = path.join(tmp, 'fixture.zip');
  execFileSync('zip', ['-q', '-r', zip, '.'], { cwd: path.join(repo, 'internal/timetable/testdata/feed-mini') });
  const feeds = path.join(tmp, 'feeds.yaml');
  writeFileSync(feeds, `feeds:\n  - id: ch\n    name: Fixture\n    static_url: ${zip}\n    attribution: "Fixture data"\n`);
  const bin = process.env.E2E_BIN;
  if (!bin) throw new Error('E2E_BIN is not set: run through playwright.config.ts (global setup builds it)');
  const port = await freePort();
  const baseURL = `http://127.0.0.1:${port}`;
  const workdir = path.join(tmp, 'work'); // not the repo, so its .env is not loaded
  mkdirSync(workdir);
  let log = '';
  const server: ChildProcess = spawn(bin, [], {
    cwd: workdir,
    env: {
      PATH: process.env.PATH,
      LEMANLIVE_FEEDS: feeds,
      LEMANLIVE_CACHE: path.join(tmp, 'cache'),
      LEMANLIVE_ADDR: `127.0.0.1:${port}`,
      LEMANLIVE_FAKE_NOW: process.env.E2E_FAKE_NOW ?? '2026-12-02T08:10:00+01:00',
    },
  });
  server.stdout?.on('data', (d) => (log += d));
  server.stderr?.on('data', (d) => (log += d));
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      if ((await fetch(`${baseURL}/healthz`)).ok) break;
    } catch {
      // not listening yet
    }
    if (server.exitCode !== null) throw new Error(`server exited early:\n${log}`);
    if (Date.now() > deadline) throw new Error(`server not healthy in 60 s:\n${log}`);
    await new Promise((r) => setTimeout(r, 200));
  }
  return { baseURL, stop: () => server.kill('SIGTERM') };
}

/** A local map style (offline suite): a background and one empty source carrying the OSM attribution. `fillBox` adds a lighter
 *  fill square so the basemap has something to compare pixels against. */
export const STYLE = {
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

/** Starts the page on a flat map, as the suite was written for: relief is on by default and would fetch elevation tiles
 *  (the suite is offline) and lift the ground under every pixel the specs measure. A choice the page stored itself is kept. */
export async function flat(target: { addInitScript: (f: () => void) => Promise<unknown> }): Promise<void> {
  await target.addInitScript(() => {
    try {
      if (localStorage.getItem('lemanlive.relief') === null) localStorage.setItem('lemanlive.relief', 'flat');
    } catch {
      // about:blank has no storage
    }
  });
}

/** Screenshots for a look at the result are written only when E2E_SHOTS=1 (they go under cache/screenshots, outside the repo). */
export const SHOTS = !!process.env.E2E_SHOTS;

/** Saves a screenshot of `page` at `rel` (relative to the repo root) when E2E_SHOTS is set; otherwise does nothing. */
export async function snap(page: import('@playwright/test').Page, rel: string, clip?: { x: number; y: number; width: number; height: number }): Promise<void> {
  if (!SHOTS) return;
  await page.screenshot({ path: path.join(repo, rel), clip });
}
