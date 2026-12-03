// After `vite build`: lists the built files the worker precaches and writes that list and a build id (a hash of the list and the
// content of every file in it) into dist/sw.js.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

const dist = new URL('../dist/', import.meta.url);
const fixed = ['/index.html', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png', '/apple-touch-icon.png'];
const missing = fixed.filter((p) => !existsSync(new URL(`.${p}`, dist)));
if (missing.length) throw new Error(`precache: not in dist: ${missing.join(', ')}`);
const list = [...fixed];
for (const f of readdirSync(new URL('assets/', dist))) if (f !== '.gitkeep' && !/\.(br|gz)$/.test(f)) list.push(`/assets/${f}`);
list.sort();
const hash = createHash('sha256');
for (const p of list) hash.update(p).update(readFileSync(new URL(`.${p}`, dist)));
const id = hash.digest('hex').slice(0, 12);

const file = new URL('sw.js', dist);
const src = readFileSync(file, 'utf8');
// the minifier may have turned the quotes, or folded the build id into a template literal: match any quote, replace the id as text
const out = src
  .replace(/(['"`])__PRECACHE__\1/, () => `'${JSON.stringify(list)}'`)
  .replaceAll('__BUILD_ID__', id);
if (out === src || out.includes('__PRECACHE__') || out.includes('__BUILD_ID__')) throw new Error('sw.js: placeholders not found');
writeFileSync(file, out);
console.log(`sw.js: ${list.length} files precached, build ${id}`);
