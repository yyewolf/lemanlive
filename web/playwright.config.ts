import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  timeout: 120_000, // includes building the Go binary
  reporter: 'list',
  use: {
    browserName: 'chromium',
    launchOptions: {
      // headless WebGL without a GPU
      args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-precise-memory-info'],
    },
  },
});
