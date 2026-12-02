// vite empties dist/ on build; restore the tracked placeholder.
import { writeFileSync } from 'node:fs';
writeFileSync(new URL('../dist/.gitkeep', import.meta.url), '');
