import { test as setup, expect } from '@playwright/test';
import { mkdirSync } from 'fs';
import path from 'path';
import { APP_URL } from './helpers/checklist';

export const AUTH_FILE = path.join(__dirname, '../playwright/.auth/user.json');

setup('save Microsoft login session', async ({ page }) => {
  setup.setTimeout(120_000);
  mkdirSync(path.dirname(AUTH_FILE), { recursive: true });

  await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });

  const emailBox = page.getByPlaceholder(/Email, phone, or Skype/i);
  const engagements = page.getByText('My Engagements').first();
  const passwordBox = page.getByRole('textbox', { name: /password/i });

  // An expired session lands on "Pick an account" instead of the email box.
  const account = process.env.ADAT_EMAIL
    ? page.getByText(process.env.ADAT_EMAIL, { exact: true }).first()
    : page.locator('[data-test-id="accountTile"]').first();

  await emailBox
    .or(engagements)
    .or(account)
    .or(passwordBox)
    .waitFor({ state: 'visible', timeout: 60_000 });

  if (await engagements.isVisible().catch(() => false)) {
    await page.context().storageState({ path: AUTH_FILE });
    return;
  }

  const email = process.env.ADAT_EMAIL;
  const password = process.env.ADAT_PASSWORD;
  if (!email || !password) {
    throw new Error('Set ADAT_EMAIL and ADAT_PASSWORD, then run: npm run login');
  }

  if (await account.isVisible().catch(() => false)) {
    await account.click();
  } else if (await emailBox.isVisible().catch(() => false)) {
    await emailBox.fill(email);
    await page.getByRole('button', { name: 'Next' }).click();
  }
  await page.getByRole('textbox', { name: /password/i }).fill(password);
  await page.getByRole('textbox', { name: /password/i }).press('Enter');
  await page.getByRole('button', { name: /^Yes$/ }).click({ timeout: 8_000 }).catch(() => {});

  await expect(page.getByText('My Engagements').first()).toBeVisible({ timeout: 60_000 });
  await page.context().storageState({ path: AUTH_FILE });
});
