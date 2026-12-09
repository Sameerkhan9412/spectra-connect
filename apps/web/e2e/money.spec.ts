import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { Long, MongoClient, ObjectId, type Db } from 'mongodb';
import { E2E_ENV } from './env';
import { PASSWORD, readyOwner, totp } from './helpers';

/**
 * D-078 journeys: the wallet's held-funds view and the two-person decision screens. The case is a
 * synthetic row written to the throwaway E2E database; money movement on approval is covered by
 * the integration tests, not here.
 */

async function axeClean(page: Page) {
  const r = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious, JSON.stringify(serious.map((v) => v.id))).toEqual([]);
}

async function withDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = new MongoClient(E2E_ENV.MONGODB_URI!);
  try {
    await client.connect();
    return await fn(client.db());
  } finally {
    await client.close();
  }
}

const userByEmail = async (db: Db, email: string) => {
  const user = await db.collection('user').findOne({ email: email.toLowerCase() });
  if (!user) throw new Error('user not found');
  return user._id.toString();
};

const grantAdmin = (email: string) =>
  withDb(async (db) => {
    const userId = await userByEmail(db, email);
    await db
      .collection('platform_admins')
      .updateOne(
        { userId },
        { $set: { email, status: 'active', grantedBy: 'e2e', grantedAt: new Date() } },
        { upsert: true },
      );
  });

/** Submits, and answers the re-authentication dialog if it appears. */
async function submitWithReauth(page: Page, button: string, secret: string, done: string | RegExp) {
  await page.getByRole('button', { name: button }).click();
  const dialog = page.getByRole('dialog', { name: /Confirm it/ });
  const result = page.getByText(done);
  await expect(dialog.or(result).first()).toBeVisible();
  if (await dialog.isVisible()) {
    await dialog.getByLabel('Password').fill(PASSWORD);
    await dialog.getByLabel('Authenticator code').fill(totp(secret));
    await dialog.getByRole('button', { name: 'Confirm' }).click();
  }
  await expect(result.first()).toBeVisible({ timeout: 20_000 });
}

test('wallet shows held funds; a charge needs a second administrator', async ({
  browser,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'journey runs once');
  test.setTimeout(240_000);
  const open = async (ip: string, name: string) => {
    const ctx = await browser.newContext({ extraHTTPHeaders: { 'x-forwarded-for': ip } });
    const page = await ctx.newPage();
    return { ctx, page, ...(await readyOwner(page, name)) };
  };

  const tenant = await open('198.51.100.121', 'Hema Holder');
  await tenant.page.goto('/app/billing');
  await expect(tenant.page.getByRole('heading', { name: 'Held for reconciliation' })).toBeVisible();
  await expect(tenant.page.getByTestId('held-for-reconciliation')).toHaveText('₹0.00');
  await expect(tenant.page.getByTestId('total-balance')).toHaveText('₹0.00');
  await axeClean(tenant.page);

  await withDb(async (db) => {
    const userId = await userByEmail(db, tenant.email);
    const m = await db.collection('memberships').findOne({ userId });
    if (!m) throw new Error('membership not found');
    const now = new Date();
    const reservationId = new ObjectId();
    const messageId = new ObjectId();
    await db.collection('messages').insertOne({
      _id: messageId,
      organizationId: m.organizationId,
      status: 'unknown',
      statusHistory: [{ status: 'unknown', at: now }],
      createdAt: now,
    });
    await db.collection('reservations').insertOne({
      _id: reservationId,
      organizationId: m.organizationId,
      status: 'active',
      kind: 'single',
      ref: { kind: 'message', id: messageId.toString() },
      line: { status: 'pending_reconciliation', amountPaise: Long.fromNumber(4500) },
      createdAt: now,
    });
    await db.collection('reconciliation_cases').insertOne({
      kind: 'unknown_outcome_escalated',
      dedupKey: `e2e:${userId}`,
      organizationId: m.organizationId,
      refs: { reservationId: reservationId.toString(), messageId: messageId.toString() },
      status: 'open',
      openedBy: 'e2e',
      notes: [],
      createdAt: now,
      updatedAt: now,
    });
  });

  const first = await open('198.51.100.122', 'Fara First');
  const second = await open('198.51.100.123', 'Sam Second');
  await grantAdmin(first.email);
  await grantAdmin(second.email);

  await first.page.goto('/admin/cases');
  await first.page.getByLabel('Support ticket reference').fill('SUP-4242');
  await first.page.getByLabel('Where the evidence is kept').fill('billing report row 3');
  await first.page.getByLabel('Date in the evidence').fill(new Date().toISOString().slice(0, 10));
  await first.page.getByLabel('Justification').fill('Meta billing report lists it as delivered');
  await submitWithReauth(first.page, 'Request approval', first.secret, /Request recorded/);
  await first.page.reload();
  // The requester can withdraw, and has no way to approve.
  await expect(first.page.getByRole('button', { name: 'Withdraw my request' })).toBeVisible();
  await expect(first.page.getByRole('button', { name: 'Record my decision' })).toHaveCount(0);
  await axeClean(first.page);

  await second.page.goto('/admin/cases');
  await expect(second.page.getByText(/Ticket SUP-4242/)).toBeVisible();
  await second.page.getByLabel('Your reason').fill('The report is for another message');
  await submitWithReauth(
    second.page,
    'Record my decision',
    second.secret,
    /Rejected\. No money|^rejected$/,
  );
  await second.page.reload();
  await expect(second.page.getByText('rejected', { exact: true })).toBeVisible();
  await axeClean(second.page);

  // The acceptance criteria themselves, read from the database rather than from a toast: the
  // request is recorded as rejected by a DIFFERENT administrator, and no money moved.
  await withDb(async (db) => {
    const d = await db.collection('money_decisions').findOne({ ticketRef: 'SUP-4242' });
    expect(d?.status).toBe('rejected');
    expect(d?.decidedBy).toBeTruthy();
    expect(d?.decidedBy).not.toBe(d?.requestedBy);
    const orgId = d!.organizationId;
    expect(await db.collection('wallet_ledger').countDocuments({ organizationId: orgId })).toBe(0);
    const res = await db.collection('reservations').findOne({ organizationId: orgId });
    expect(res?.line?.status).toBe('pending_reconciliation'); // still held, not charged or released
    const c = await db.collection('reconciliation_cases').findOne({ organizationId: orgId });
    expect(c?.status).toBe('open');
  });

  for (const s of [tenant, first, second]) await s.ctx.close();
});
