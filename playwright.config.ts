import { defineConfig, devices } from '@playwright/test';

/**
 * These specs answer "Yes" to every question and click Save, so they write real
 * data into the app. They are kept out of the default projects and only run via
 * the dedicated `fill` project (npm run fill).
 */
const WRITES_TO_THE_APP = /(checklist-sections|isa210-checklist)\.spec\.ts/;

const AUTHED = { storageState: 'playwright/.auth/user.json' };

/**
 * See https://playwright.dev/docs/test-configuration.
 */
export default defineConfig({
  testDir: './tests',
  /* Run tests in files in parallel */
  fullyParallel: true,
  /* Fail the build on CI if you accidentally left test.only in the source code. */
  forbidOnly: !!process.env.CI,
  /* Retry on CI only */
  retries: process.env.CI ? 2 : 0,
  /* Opt out of parallel tests on CI. */
  workers: process.env.CI ? 1 : undefined,
  /* Reporter to use. See https://playwright.dev/docs/test-reporters */
  reporter: 'html',
  /* Shared settings for all the projects below. See https://playwright.dev/docs/api/class-testoptions. */
  use: {
    /* Collect trace when retrying the failed test. See https://playwright.dev/docs/trace-viewer */
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },

  projects: [
    { name: 'setup', testMatch: /auth\.setup\.ts/ },
    // Rebuilds reports/question-comparison.{md,html} from the saved json — no browser.
    { name: 'report', testMatch: /render-report\.ts/ },
    {
      name: 'chromium',
      testIgnore: [/auth\.setup\.ts/, WRITES_TO_THE_APP],
      use: { ...devices['Desktop Chrome'], ...AUTHED },
    },
    {
      name: 'Microsoft Edge',
      testIgnore: [/auth\.setup\.ts/, WRITES_TO_THE_APP],
      use: { ...devices['Desktop Edge'], channel: 'msedge', ...AUTHED },
    },
    {
      name: 'fill',
      testMatch: WRITES_TO_THE_APP,
      // Every spec here saves against the same engagement, so they must not overlap.
      fullyParallel: false,
      workers: 1,
      use: { ...devices['Desktop Chrome'], ...AUTHED },
    },
  ],
});
