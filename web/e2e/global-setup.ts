import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repo = path.resolve(import.meta.dirname, '../..');

/**
 * Builds the app for e2e without touching `bin/`: the web bundle with the debug hook (VITE_DEBUG=1) into web/dist,
 * which the Go binary embeds, then the binary into a temp dir (E2E_BIN). Global teardown rebuilds a production
 * web/dist, so no debug bundle is left behind.
 */
export default function globalSetup(): void {
  execFileSync('pnpm', ['-C', 'web', 'build'], { cwd: repo, stdio: 'inherit', env: { ...process.env, VITE_DEBUG: '1' } });
  const bin = path.join(mkdtempSync(path.join(tmpdir(), 'lemanlive-e2e-bin-')), 'lemanlive');
  execFileSync('go', ['build', '-tags', 'timetzdata', '-o', bin, './cmd/lemanlive'], { cwd: repo, stdio: 'inherit' });
  process.env.E2E_BIN = bin;
}
