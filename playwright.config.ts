import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './test/ui', fullyParallel: false, workers: 1, use: { baseURL: 'http://127.0.0.1:4319', browserName: 'chromium', headless: true },
  webServer: { command: `node scripts/build-workflow-demos.mjs && PORT=4319 XENTROPY_DATA_DIR=.ui-test-data-${process.pid} npm start`, url: 'http://127.0.0.1:4319', reuseExistingServer: false, gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 } },
});
