import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { MongoClient } from 'mongodb';
import { E2E_ENV } from './env';
import { lastEmailTo, PASSWORD, readyOwner, totp } from './helpers';

/**
 * 5i journeys: platform admin console and tenant reports. The admin grant is written straight to
 * the throwaway E2E database, standing in for the `admin:grant` command-line script.
 */

async function axeClean(page: Page) {
  const r = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious, JSON.stringify(serious.map((v) => v.id))).toEqual([]);
}

async function grantAdmin(email: string) {
  const client = new MongoClient(E2E_ENV.MONGODB_URI!);
  try {
    await client.connect();
    const db = client.db();
    const user = await db.collection('user').findOne({ email: email.toLowerCase() });
    if (!user) throw new Error('admin user not found');
    await db
      .collection('platform_admins')
      .updateOne(
        { userId: user._id.toString() },
        { $set: { email, status: 'active', grantedBy: 'e2e', grantedAt: new Date() } },
        { upsert: true },
      );
  } finally {
    await client.close();
  }
}

async function confirmReauth(page: Page, secret: string) {
  const dialog = page.getByRole('dialog', { name: /Confirm it/ });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Password').fill(PASSWORD);
  await dialog.getByLabel('Authenticator code').fill(totp(secret));
  await dialog.getByRole('button', { name: 'Confirm' }).click();
}

test('admin console: hidden from tenants; suspend and reactivate; support access notifies the owner', async ({
  browser,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'journey runs once');
  test.setTimeout(240_000);
  // A tenant owner.
  const tenantCtx = await browser.newContext({
    extraHTTPHeaders: { 'x-forwarded-for': '198.51.100.91' },
  });
  const tenant = await tenantCtx.newPage();
  const owner = await readyOwner(tenant, 'Tara Tenant');
  // Tenant users never see the admin area (404).
  const res = await tenant.goto('/admin');
  expect(res?.status()).toBe(404);

  // A platform admin (account + 2FA, then granted from the command line).
  const adminCtx = await browser.newContext({
    extraHTTPHeaders: { 'x-forwarded-for': '198.51.100.92' },
  });
  const page = await adminCtx.newPage();
  const admin = await readyOwner(page, 'Ada Admin');
  await grantAdmin(admin.email);
  await page.goto('/admin');
  await expect(page.getByRole('heading', { name: 'Operations' })).toBeVisible();
  await axeClean(page);

  await page.getByRole('link', { name: 'Organizations' }).click();
  await page.getByLabel('Search by name').fill('Tara Tenant');
  await page.getByRole('button', { name: 'Search' }).click();
  await page.getByRole('link', { name: 'Tara Tenant Retail' }).click();
  await expect(page.getByRole('heading', { name: 'Tara Tenant Retail' })).toBeVisible();
  await axeClean(page);

  // Suspend (reason + re-auth): the tenant becomes read-only with a banner.
  await page
    .getByLabel('Reason (recorded in both audit logs)')
    .fill('E2E check of the suspension flow');
  await page.getByRole('button', { name: 'Suspend', exact: true }).click();
  await confirmReauth(page, admin.secret);
  await expect(page.getByText(/Suspended\. \d+ campaign\(s\) paused\./)).toBeVisible();
  await lastEmailTo(owner.email, 'Your organization has been suspended');
  await tenant.goto('/app');
  await expect(tenant.getByText('This organization is suspended.', { exact: false })).toBeVisible();

  await page.reload();
  await page.getByLabel('Reason (recorded in both audit logs)').fill('E2E check complete');
  await page.getByRole('button', { name: 'Reactivate' }).click();
  await expect(page.getByText('Reactivated.')).toBeVisible();

  // Customer content is refused without a grant; a grant notifies the owner.
  await page.getByRole('button', { name: 'View recent messages' }).click();
  await expect(page.getByText('An active support access grant is required')).toBeVisible();
  await page.getByLabel('Ticket reference').last().fill('SUP-E2E');
  await page
    .getByLabel('Reason', { exact: true })
    .last()
    .fill('Customer asked us to check their inbox');
  await page.getByRole('button', { name: 'Grant access' }).click();
  await expect(
    page.getByText('Access granted. The organization owner has been notified.'),
  ).toBeVisible();
  await lastEmailTo(owner.email, 'Platform support accessed your organization');
  await page.reload();
  await page.getByRole('button', { name: 'View recent messages' }).click();
  await expect(page.getByText('Nothing to show.')).toBeVisible();

  await page.getByRole('link', { name: 'Audit log' }).click();
  await expect(page.getByText('support.content_read').first()).toBeVisible();
  await expect(page.getByText('org.suspended').first()).toBeVisible();
  await axeClean(page);
  await tenantCtx.close();
  await adminCtx.close();
});

test('reports: overview dashboard and usage page', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'journey runs once');
  test.setTimeout(120_000);
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': '198.51.100.93' });
  await readyOwner(page, 'Rhea Reports');
  await expect(page.getByTestId('stat-Delivered')).toHaveText('0');
  await expect(page.getByText('Outcome unknown')).toBeVisible();
  await page.getByRole('link', { name: 'Last 7 days' }).click();
  await expect(page.getByRole('link', { name: 'Last 7 days' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await axeClean(page);
  await page.getByRole('link', { name: 'Reports' }).click();
  await expect(page.getByRole('heading', { name: 'Usage and spend' })).toBeVisible();
  await expect(page.getByTestId('total-charged')).toHaveText('₹0.00');
  await axeClean(page);
});

test('admin and reports fit a 360 px screen', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile-360', 'mobile layout check');
  test.setTimeout(120_000);
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': '198.51.100.94' });
  const a = await readyOwner(page, 'Mo Admin');
  await grantAdmin(a.email);
  for (const path of ['/app', '/app/reports', '/admin', '/admin/tenants']) {
    await page.goto(path);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow, path).toBeLessThanOrEqual(0);
  }
  await axeClean(page);
});
