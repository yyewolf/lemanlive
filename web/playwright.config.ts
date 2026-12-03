import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  globalSetup: './e2e/global-setup.ts', // debug web bundle + a temp Go binary; bin/ is never touched
  globalTeardown: './e2e/global-teardown.ts', // a production web/dist again
  timeout: 120_000, // includes building the Go binary
  reporter: 'list',
  use: {
    browserName: 'chromium',
    serviceWorkers: 'block', // page.route stubs must see every request; e2e/pwa.spec.ts alone allows the worker
    launchOptions: {
      // headless WebGL without a GPU
      args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-precise-memory-info'],
    },
  },
});
