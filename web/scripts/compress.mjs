// After the precache step (it rewrites sw.js and lists dist/assets): writes a brotli (.br) and a gzip (.gz) copy
// beside every text file of dist, when the copy is smaller. The Go server sends the copy a browser accepts
// (internal/api/precompressed.go, which lists the same kinds of file); the copies are not pages of their own and are
// not in the worker's precache list.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const KINDS = new Set(['.js', '.mjs', '.css', '.html', '.svg', '.json', '.webmanifest']);
const MIN_BYTES = 1024; // below this the headers outweigh the saving

const dist = new URL('../dist/', import.meta.url);
let files = 0;
let plain = 0;
let br = 0;
let gz = 0;
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const url = new URL(name, dir);
    if (statSync(url).isDirectory()) {
      walk(new URL(`${name}/`, dir));
      continue;
    }
    if (!KINDS.has(extname(name))) continue;
    const data = readFileSync(url);
    if (data.length < MIN_BYTES) continue;
    const b = brotliCompressSync(data, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
        [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
        [constants.BROTLI_PARAM_SIZE_HINT]: data.length,
      },
    });
    const g = gzipSync(data, { level: constants.Z_BEST_COMPRESSION });
    if (b.length < data.length) writeFileSync(new URL(`${name}.br`, dir), b);
    if (g.length < data.length) writeFileSync(new URL(`${name}.gz`, dir), g);
    files++;
    plain += data.length;
    br += b.length;
    gz += g.length;
  }
};
walk(dist);
const kb = (n) => `${(n / 1024).toFixed(0)} kB`;
console.log(`compress: ${files} files, ${kb(plain)} plain, ${kb(br)} brotli, ${kb(gz)} gzip`);
