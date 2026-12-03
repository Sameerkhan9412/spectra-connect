import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { lastEmailTo, PASSWORD, signIn, signUpAndVerify, totp, uniqueEmail } from './helpers';

/** 5b journeys (J1 + team): sign-up → verify → onboarding → MFA → invite → accept. */

async function axeClean(page: Page) {
  const r = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious, JSON.stringify(serious.map((v) => v.id))).toEqual([]);
}

test.describe.configure({ mode: 'serial' });

test('anonymous users are sent to sign in (SEC-001)', async ({ page }) => {
  await page.goto('/app');
  await expect(page).toHaveURL(/\/login\?next=%2Fapp|\/login\?next=\/app/);
  await axeClean(page);
});

test('owner journey: sign up, verify, onboard, enrol MFA, invite; marketer accepts', async ({
  page,
  browser,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'full journey runs once');
  test.setTimeout(120_000);
  const owner = uniqueEmail('owner');
  const marketer = uniqueEmail('marketer');

  // Sign-up and verification (AUTH-001)
  await signUpAndVerify(page, 'Olivia Owner', owner);
  await signIn(page, owner);

  // Onboarding (TEN-001)
  await expect(page).toHaveURL(/\/onboarding/);
  await axeClean(page);
  await page.getByLabel('Business name').fill('Acme Retail E2E');
  await page.getByRole('button', { name: 'Create organization' }).click();

  // Owners must enrol MFA before using the app (AUTH-004)
  await expect(page).toHaveURL(/\/mfa\/setup/);
  await page.getByLabel('Confirm your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Continue' }).click();
  const secret = (await page.getByTestId('totp-secret').textContent())!.trim();
  await page.getByLabel('6-digit code from the app').fill(totp(secret));
  await page.getByRole('button', { name: 'Verify and turn on' }).click();
  await expect(
    page.getByRole('list', { name: 'Recovery codes' }).getByRole('listitem'),
  ).toHaveCount(10);
  await page.getByLabel('I have saved my recovery codes').check();
  await page.getByRole('button', { name: 'Finish' }).click();

  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  await axeClean(page);

  // Invite a marketer (TEN-003/004); marketer role needs no re-auth
  await page.goto('/app/settings/team');
  await expect(page.getByRole('heading', { name: 'Team' })).toBeVisible();
  await page.getByLabel('Email').fill(marketer);
  await page.getByLabel('Role').selectOption('marketer');
  await page.getByRole('button', { name: 'Send invitation' }).click();
  await expect(page.getByText('Invitation sent')).toBeVisible();
  await expect(page.getByText(marketer)).toBeVisible();
  await axeClean(page);

  // Inviting a billing manager requires re-authentication (AUTH-010)
  await page.getByLabel('Email').fill(uniqueEmail('billing'));
  await page.getByLabel('Role').selectOption('billing_manager');
  await page.getByRole('button', { name: 'Send invitation' }).click();
  await expect(page.getByRole('dialog', { name: /Confirm it/ })).toBeVisible();
  await page.getByRole('dialog').getByLabel('Password').fill(PASSWORD);
  await page.getByRole('dialog').getByLabel('Authenticator code').fill(totp(secret));
  await page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByText('Invitation sent')).toBeVisible();

  // Marketer signs up in a separate browser context and accepts
  const ctx2 = await browser.newContext();
  const p2 = await ctx2.newPage();
  const invite = await lastEmailTo(marketer, 'invited');
  await signUpAndVerify(p2, 'Manoj Marketer', marketer);
  await signIn(p2, marketer);
  await expect(p2).toHaveURL(/\/onboarding/); // no organization yet
  await p2.goto(new URL(invite.url).pathname);
  await p2.getByRole('button', { name: 'Accept invitation' }).click();
  await expect(p2.getByRole('heading', { name: 'Overview' })).toBeVisible();

  // Marketers see the team but cannot manage it (PERMISSION_MATRIX)
  await p2.goto('/app/settings/team');
  await expect(p2.getByRole('heading', { name: 'Team' })).toBeVisible();
  await expect(p2.getByRole('button', { name: 'Send invitation' })).toHaveCount(0);
  await expect(p2.getByText('Olivia Owner')).toBeVisible();
  await ctx2.close();
});

test('repeated wrong passwords show the lockout message (AUTH-003)', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'runs once');
  test.setTimeout(120_000);
  // Own client IP so the per-IP rate limit shared by other tests does not interfere;
  // this test exercises the per-account lockout (AUTH-003).
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': '198.51.100.23' });
  const email = uniqueEmail('locked');
  for (let i = 0; i < 10; i++) {
    await signIn(page, email, 'not the right password');
    // Progressive delay (up to 5 s per attempt after 5 failures) is part of AUTH-003.
    await expect(page.getByText('Email or password is incorrect.')).toBeVisible({
      timeout: 15_000,
    });
  }
  await signIn(page, email, 'not the right password');
  await expect(page.getByText('Too many sign-in attempts. Please try again later.')).toBeVisible({
    timeout: 15_000,
  });
});

test('auth pages are accessible (NFR-009)', async ({ page }) => {
  for (const path of [
    '/login',
    '/signup',
    '/forgot-password',
    '/reset-password?token=x',
    '/verify-email',
  ]) {
    await page.goto(path);
    await axeClean(page);
  }
});
