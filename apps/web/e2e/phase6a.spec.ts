import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { MongoClient, ObjectId } from 'mongodb';
import { E2E_ENV } from './env';
import { lastEmailTo, PASSWORD, readyOwner, totp } from './helpers';

/**
 * 6a journeys: notification centre (NOTIF-002), owner two-factor recovery (AUTH-012) and pricing
 * drafts (ADMIN-004). Events and admin grants are written straight to the throwaway E2E database,
 * standing in for billing events and the `admin:grant` script. Mock providers only.
 */

async function axeClean(page: Page) {
  const r = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious, JSON.stringify(serious.map((v) => v.id))).toEqual([]);
}

async function withDb<T>(fn: (db: ReturnType<MongoClient['db']>) => Promise<T>) {
  const client = new MongoClient(E2E_ENV.MONGODB_URI!);
  try {
    await client.connect();
    return await fn(client.db());
  } finally {
    await client.close();
  }
}

async function grantAdmin(email: string) {
  await withDb(async (db) => {
    const user = await db.collection('user').findOne({ email: email.toLowerCase() });
    if (!user) throw new Error('admin user not found');
    await db
      .collection('platform_admins')
      .updateOne(
        { userId: user._id.toString() },
        { $set: { email, status: 'active', grantedBy: 'e2e', grantedAt: new Date() } },
        { upsert: true },
      );
  });
}

/** Queues a low-balance event for the owner's organization (what the wallet does on a debit). */
async function queueLowBalance(email: string) {
  await withDb(async (db) => {
    const user = await db.collection('user').findOne({ email: email.toLowerCase() });
    const m = await db
      .collection('memberships')
      .findOne({ userId: user!._id.toString(), role: 'organization_owner' });
    const org = m!.organizationId as ObjectId;
    await db.collection('outbox_events').insertOne({
      type: 'billing.notify',
      organizationId: org,
      payload: { organizationId: org.toString(), kind: 'low_balance', availablePaise: '4500' },
      dedupKey: `e2e-lowbal:${new ObjectId().toString()}`,
      status: 'pending',
      availableAt: new Date(),
      attempts: 0,
    });
  });
}

async function confirmReauth(page: Page, secret: string) {
  const dialog = page.getByRole('dialog', { name: /Confirm it/ });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Password').fill(PASSWORD);
  await dialog.getByLabel('Authenticator code').fill(totp(secret));
  await dialog.getByRole('button', { name: 'Confirm' }).click();
}

test('notification centre: unread badge, list, open marks read, email sent', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'journey runs once');
  test.setTimeout(150_000);
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': '198.51.100.101' });
  const owner = await readyOwner(page, 'Nina Notify');
  await queueLowBalance(owner.email);
  await queueLowBalance(owner.email); // two notices: one opened, one left for "mark all"
  await lastEmailTo(owner.email, 'Wallet balance is low');
  await page.goto('/app');
  const bell = page.getByRole('link', { name: /Notifications, \d+ unread/ });
  await expect(bell).toBeVisible();
  await bell.click();
  await expect(page.getByRole('heading', { name: 'Notifications' })).toBeVisible();
  await expect(
    page.getByText('Your available balance is ₹45.00.', { exact: false }).first(),
  ).toBeVisible();
  await axeClean(page);
  // The worker delivers both notices; reload until the second is in.
  await expect(async () => {
    await page.reload();
    await expect(page.getByRole('button', { name: /Wallet balance is low/ })).toHaveCount(2, {
      timeout: 2_000,
    });
  }).toPass({ timeout: 60_000 });
  await page
    .getByRole('button', { name: /Wallet balance is low/ })
    .first()
    .click();
  await expect(page).toHaveURL(/\/app\/billing/);
  await page.goto('/app/notifications');
  await page.getByRole('button', { name: 'Mark all as read' }).click();
  await expect(page.getByRole('link', { name: 'Notifications', exact: true })).toBeVisible();
});

test('owner two-factor recovery: second admin approves; the owner sees it and cancels', async ({
  browser,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'journey runs once');
  test.setTimeout(300_000);
  const ctx = (ip: string) => browser.newContext({ extraHTTPHeaders: { 'x-forwarded-for': ip } });
  const ownerCtx = await ctx('198.51.100.111');
  const ownerPage = await ownerCtx.newPage();
  const owner = await readyOwner(ownerPage, 'Omar Owner');

  const aCtx = await ctx('198.51.100.112');
  const a = await aCtx.newPage();
  const adminA = await readyOwner(a, 'Arun AdminA');
  await grantAdmin(adminA.email);
  const bCtx = await ctx('198.51.100.113');
  const b = await bCtx.newPage();
  const adminB = await readyOwner(b, 'Bela AdminB');
  await grantAdmin(adminB.email);

  // Admin A opens the request after the identity checks (two, one strong).
  await a.goto('/admin/recovery');
  await expect(a.getByRole('heading', { name: 'Account recovery (two-factor)' })).toBeVisible();
  await axeClean(a);
  await a.getByLabel("Owner's registered email").fill(owner.email);
  await a.locator('#rc-ticket').fill('SUP-E2E-6A'); // the escalation form has its own ticket field
  await a.getByLabel('Where the evidence is kept (ticket attachment)').fill('SUP-E2E-6A file 1');
  await a.getByLabel(/Live video call/).check();
  await a.getByLabel(/recent payment/).check();
  await a.getByLabel('Reason', { exact: true }).fill('Owner lost the phone with the authenticator');
  await a.getByRole('button', { name: 'Open request' }).click();
  await confirmReauth(a, adminA.secret);
  await expect(a.getByText('Request opened.', { exact: false })).toBeVisible();
  await lastEmailTo(owner.email, 'Two-factor reset requested');
  // The requester cannot approve their own request.
  await a.reload();
  await expect(a.getByRole('button', { name: 'Record decision' })).toHaveCount(0);

  // Admin B approves; the reset is scheduled after the waiting period.
  await b.goto('/admin/recovery');
  await b.getByLabel('Reason', { exact: true }).last().fill('Checked the ticket evidence myself');
  await b.getByRole('button', { name: 'Record decision' }).click();
  await confirmReauth(b, adminB.secret);
  // The decision form closes with the request; the list then shows when the reset takes effect.
  await expect(b.getByText(/Takes effect/)).toBeVisible({ timeout: 15_000 });
  await lastEmailTo(owner.email, 'Two-factor reset approved');

  // The owner sees the open reset and cancels it.
  await ownerPage.goto('/account/security');
  await expect(ownerPage.getByText('A two-factor reset is open for your account')).toBeVisible();
  await axeClean(ownerPage);
  await ownerPage.getByRole('button', { name: 'Cancel the reset' }).click();
  await confirmReauth(ownerPage, owner.secret); // 6a-S02
  await expect(ownerPage.getByText('The reset request was cancelled.')).toBeVisible();
  await lastEmailTo(owner.email, 'Two-factor reset cancelled');
  await b.reload();
  await expect(b.getByText('Cancelled by the account owner', { exact: false })).toBeVisible();

  // Pricing draft from the admin console (synthetic test rates).
  await a.goto('/admin/pricing');
  await a.getByLabel('Effective from (UTC)').fill('2027-01-01T00:00');
  await a.getByLabel('Markup value').fill('2000');
  await a.getByLabel('Rates (one per line)').fill('marketing,IN,INR,0.75,1');
  await a.getByLabel(/Synthetic test data/).check();
  await a.getByRole('button', { name: 'Create draft' }).click();
  await expect(a.getByText('Draft created', { exact: false })).toBeVisible();
  await axeClean(a);

  await ownerCtx.close();
  await aCtx.close();
  await bCtx.close();
});
