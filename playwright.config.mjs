import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  workers: 1,
  timeout: 90_000,
  expect: {timeout: 15_000},
  reporter: [['list'],['html',{open:'never'}]],
  use: { ...devices['Desktop Chrome'], baseURL: process.env.TEST_WEB_ORIGIN ?? 'http://localhost:8080',
    actionTimeout: 12000, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
});
