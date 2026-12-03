// Renders public/icon.svg to the PNG icons with Playwright's Chromium: `node scripts/icons.mjs` (or `pnpm icons`).
// The regular icons crop the drawing slightly (the mark fills more of the square); the maskable one is the whole drawing,
// whose mark lies inside the central 80 % that a launcher's mask keeps.
import { readFileSync, writeFileSync } from 'node:fs';
import { chromium } from '@playwright/test';

const pub = new URL('../public/', import.meta.url);
const svg = readFileSync(new URL('icon.svg', pub), 'utf8');
const CROP = '40 40 432 432';

const targets = [
  ['icon-192.png', 192, CROP],
  ['icon-512.png', 512, CROP],
  ['icon-maskable-512.png', 512, '0 0 512 512'],
  ['apple-touch-icon.png', 180, CROP],
];

const browser = await chromium.launch();
try {
  for (const [name, size, viewBox] of targets) {
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    const inline = svg.replace(/viewBox="[^"]*"/, `viewBox="${viewBox}" width="${size}" height="${size}"`);
    await page.setContent(`<!doctype html><body style="margin:0;background:#0c0f16">${inline}</body>`);
    writeFileSync(new URL(name, pub), await page.screenshot({ clip: { x: 0, y: 0, width: size, height: size } }));
    await page.close();
  }
} finally {
  await browser.close();
}
