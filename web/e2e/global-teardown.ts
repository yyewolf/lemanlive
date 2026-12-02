import { execFileSync } from 'node:child_process';
import path from 'node:path';

const repo = path.resolve(import.meta.dirname, '../..');

/** Puts a production web/dist back (no debug hook) after the e2e debug build. */
export default function globalTeardown(): void {
  execFileSync('pnpm', ['-C', 'web', 'build'], { cwd: repo, stdio: 'inherit', env: { ...process.env, VITE_DEBUG: '' } });
}
