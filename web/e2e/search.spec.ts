import { expect, test, type Locator, type Page } from '@playwright/test';
import { snap, startFixtureServer, STYLE, flat } from './fixture';

// The fixture feed on Wednesday 2 December 2026 at 07:50 (as e2e/journey.spec.ts): the S10 leaves "Genève, gare Cornavin"
// at 08:00 for Annemasse. "la" finds two of its stops: Lancy-Pont-Rouge (it starts with it) and Plainpalais.
let server = { baseURL: '', stop: () => {} };
test.beforeAll(async () => {
  const was = process.env.E2E_FAKE_NOW;
  process.env.E2E_FAKE_NOW = '2026-12-02T07:50:00+01:00';
  try {
    server = await startFixtureServer();
  } finally {
    if (was === undefined) delete process.env.E2E_FAKE_NOW;
    else process.env.E2E_FAKE_NOW = was;
  }
});
test.afterAll(() => server.stop());
test.beforeEach(async ({ page }) => {
  await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ json: STYLE }));
  await flat(page);
});

const ANNEMASSE = '8501010';
const opener = (page: Page) => page.getByRole('button', { name: 'Search', exact: true });
const field = (page: Page) => page.getByRole('combobox', { name: 'Search stops' });
const options = (page: Page) => page.getByRole('listbox', { name: 'Stops' }).getByRole('option');
const note = (page: Page) => page.getByRole('search').getByRole('status');
const stopPanel = (page: Page, name: string) => page.getByRole('region', { name, exact: true });

async function open(page: Page, hash = ''): Promise<void> {
  await page.goto(`${server.baseURL}/?debug=1${hash}`);
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible();
  await expect(opener(page)).toBeVisible();
}
const overlap = async (a: Locator, b: Locator) => {
  const [p, q] = [(await a.boundingBox())!, (await b.boundingBox())!];
  return p.x < q.x + q.width && q.x < p.x + p.width && p.y < q.y + q.height && q.y < p.y + p.height;
};

test('"/" opens the search; typing lists stops with their modes; arrows and Enter open one and the map goes to it', async ({ page }) => {
  await open(page, '#map=9.00/46.2102/6.1424/0/0');
  await page.keyboard.press('/');
  await expect(field(page)).toBeFocused();
  await expect(field(page)).toHaveValue(''); // the "/" itself is not typed
  await expect(field(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(note(page)).toHaveText('Type the name of a stop or station.');

  await page.keyboard.type('la');
  await expect(options(page)).toHaveText([/^Lancy-Pont-Rouge\s*Train$/, /^Plainpalais\s*Tram$/]);
  await expect(field(page)).toHaveAttribute('aria-expanded', 'true');
  // the first result is the active one, and the field says so to assistive technology
  const first = options(page).nth(0);
  await expect(first).toHaveAttribute('aria-selected', 'true');
  expect(await field(page).getAttribute('aria-activedescendant')).toBe(await first.getAttribute('id'));
  expect(await field(page).getAttribute('aria-controls')).toBe(await page.getByRole('listbox', { name: 'Stops' }).getAttribute('id'));

  await page.keyboard.press('ArrowDown');
  await expect(options(page).nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(first).toHaveAttribute('aria-selected', 'false');
  await page.keyboard.press('ArrowDown'); // around the end
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowUp');
  await expect(options(page).nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(field(page)).toBeFocused(); // focus never leaves the field
  await snap(page, 'cache/screenshots/search-open.png');

  await page.keyboard.press('Control+a');
  await page.keyboard.type('annem');
  await expect(options(page)).toHaveText([/^Annemasse\s*Train$/]);
  await page.keyboard.press('Enter');

  const panel = stopPanel(page, 'Annemasse');
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('heading', { level: 2 })).toBeFocused();
  await expect(field(page)).toHaveCount(0); // the search has folded back
  await expect(opener(page)).toBeVisible();
  // the map went to the stop, close enough to see around it
  await expect.poll(() => new URL(page.url()).hash, { timeout: 15_000 }).toMatch(/^#map=14\.00\/46\.199\d*\/6\.236\d*\/.*stop=8501010/);
  expect(new URL(page.url()).hash).toContain(`stop=${ANNEMASSE}`);
});

test('Enter right after typing takes the first result once it comes', async ({ page }) => {
  await open(page);
  await opener(page).click();
  await expect(field(page)).toBeFocused();
  await page.keyboard.type('plainp');
  await page.keyboard.press('Enter'); // before the debounce has even asked
  await expect(stopPanel(page, 'Plainpalais')).toBeVisible();
});

test('Escape closes the search and nothing else; a click outside closes it too', async ({ page }) => {
  await open(page, `#map=13.00/46.2102/6.1424/0/0&stop=${ANNEMASSE}`);
  const panel = stopPanel(page, 'Annemasse');
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press('/');
  await page.keyboard.type('la');
  await expect(options(page)).toHaveCount(2);
  await page.keyboard.press('Escape');
  await expect(field(page)).toHaveCount(0);
  await expect(opener(page)).toBeFocused();
  await expect(panel).toBeVisible(); // the stop behind it stays open

  // opened again it starts empty
  await page.keyboard.press('Enter');
  await expect(field(page)).toHaveValue('');
  await page.keyboard.type('la');
  await expect(options(page)).toHaveCount(2);
  await panel.getByRole('heading', { level: 2 }).click();
  await expect(field(page)).toHaveCount(0);

  // "/" typed in the field is text, not the shortcut
  await opener(page).click();
  await page.keyboard.type('a/b');
  await expect(field(page)).toHaveValue('a/b');
});

test('a click on a result opens it; "Route" on a result plans a journey there, as Shift+Enter does', async ({ page, context }) => {
  await context.grantPermissions(['geolocation']);
  await context.setGeolocation({ latitude: 46.2104, longitude: 6.1426 }); // by Cornavin
  await open(page);
  await opener(page).click();
  await page.keyboard.type('lancy');
  await options(page).filter({ hasText: 'Lancy-Pont-Rouge' }).click();
  await expect(stopPanel(page, 'Lancy-Pont-Rouge')).toBeVisible();

  await page.keyboard.press('/');
  await page.keyboard.type('annemasse');
  await expect(options(page)).toHaveCount(1);
  await page.getByRole('button', { name: 'Route to Annemasse' }).click();
  const route = page.getByRole('region', { name: 'Route to Annemasse' });
  await expect(route).toBeVisible();
  await expect(route.getByRole('listitem')).toHaveCount(3); // walk, S10, walk
  await expect(stopPanel(page, 'Lancy-Pont-Rouge')).toHaveCount(0); // the route took the stop's place
  await expect(field(page)).toHaveCount(0);
  await route.getByRole('button', { name: 'Close' }).click();
  await expect(route).toHaveCount(0);

  await page.keyboard.press('/');
  await page.keyboard.type('annemasse');
  await expect(options(page)).toHaveCount(1);
  await page.keyboard.press('Shift+Enter');
  await expect(page.getByRole('region', { name: 'Route to Annemasse' }).getByRole('listitem')).toHaveCount(3);
});

test('says when nothing matches and when the search cannot be reached, and Enter tries again', async ({ page }) => {
  await open(page);
  await page.keyboard.press('/');
  await page.keyboard.type('g');
  await expect(note(page)).toHaveText('Type the name of a stop or station.'); // one letter is not asked for
  await page.keyboard.type('zzz');
  await expect(note(page)).toHaveText('No stop matches “gzzz”.');
  await expect(options(page)).toHaveCount(0);

  let fail = true;
  let held: (() => void) | undefined;
  await page.route('**/api/stops/search**', async (route) => {
    if (fail) return route.abort();
    await new Promise<void>((r) => (held = r)); // held back, to see the loading state
    return route.continue();
  });
  await page.keyboard.press('Control+a');
  await page.keyboard.type('annemasse');
  await expect(note(page)).toHaveText('The search could not be reached. Press Enter to try again.');
  fail = false;
  await page.keyboard.press('Enter');
  await expect(note(page)).toHaveText('Searching…');
  await expect.poll(() => held !== undefined).toBe(true);
  held!();
  await expect(options(page)).toHaveText([/^Annemasse/]);
  await expect(note(page)).toHaveText('1 stop'); // for a screen reader; not drawn
});

test('the search sits top left clear of the other chrome, on a desktop and on a 360 px phone', async ({ page }) => {
  const status = page.locator('.dock .strip');
  const zoom = page.locator('.maplibregl-ctrl-top-right');
  const attribution = page.locator('.maplibregl-ctrl-attrib');
  const clear = async (el: Locator) => {
    for (const other of [status, zoom, attribution]) expect(await overlap(el, other)).toBe(false);
  };

  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, `#map=13.00/46.2102/6.1424/0/0&stop=${ANNEMASSE}`);
  const panel = stopPanel(page, 'Annemasse');
  await expect(panel).toBeVisible({ timeout: 30_000 });
  let box = (await opener(page).boundingBox())!;
  expect([box.x, box.y]).toEqual([0, 0]);
  await clear(opener(page));
  await opener(page).click();
  await page.keyboard.type('la');
  await expect(options(page)).toHaveCount(2);
  const search = page.getByRole('search');
  await clear(search);
  expect(await overlap(search, panel)).toBe(false);
  await snap(page, 'cache/screenshots/search-desktop.png');
  await page.keyboard.press('Escape');

  await page.setViewportSize({ width: 360, height: 740 });
  await expect(opener(page)).toBeVisible();
  await clear(opener(page));
  box = (await opener(page).boundingBox())!;
  expect(box.x).toBe(0);
  expect(box.height).toBeGreaterThanOrEqual(26); // the chrome's control height (2rem of 13 px)
  await snap(page, 'cache/screenshots/search-phone-closed.png');
  await opener(page).click();
  await page.keyboard.type('la');
  await expect(options(page)).toHaveCount(2);
  await clear(search);
  box = (await search.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(360);
  expect(box.width).toBeGreaterThan(250); // room to read a name
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await snap(page, 'cache/screenshots/search-phone.png');
});
