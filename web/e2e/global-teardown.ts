import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import path from 'node:path';

const repo = path.resolve(import.meta.dirname, '../..');

/** Puts a production web/dist back (no debug hook) after the e2e debug build, and removes the temp binary's dir. */
export default function globalTeardown(): void {
  const bin = process.env.E2E_BIN;
  if (bin && path.basename(path.dirname(bin)).startsWith('lemanlive-e2e-bin-')) rmSync(path.dirname(bin), { recursive: true, force: true });
  execFileSync('pnpm', ['-C', 'web', 'build'], { cwd: repo, stdio: 'inherit', env: { ...process.env, VITE_DEBUG: '' } });
}
