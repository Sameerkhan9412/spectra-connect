import { createHmac } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { E2E_PAYMENTS_WEBHOOK_SECRET } from './env';
import { PASSWORD, readyOwner, totp } from './helpers';

/** 5e journeys: wallet, recharge (simulated checkout), ledger, receipts, refunds, subscription. */

async function axeClean(page: Page) {
  const r = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious, JSON.stringify(serious.map((v) => v.id))).toEqual([]);
}

const sign = (body: string) =>
  createHmac('sha256', E2E_PAYMENTS_WEBHOOK_SECRET).update(body).digest('hex');

test('payment webhook endpoint enforces signature and event ID (P3)', async ({ request }) => {
  const body = JSON.stringify({ entity: 'event', event: 'invoice.paid', payload: {} });
  const headers = { 'content-type': 'application/json' };
  expect((await request.post('/api/webhooks/razorpay', { data: body, headers })).status()).toBe(
    401,
  );
  expect(
    (
      await request.post('/api/webhooks/razorpay', {
        data: body,
        headers: {
          ...headers,
          'x-razorpay-signature': '0'.repeat(64),
          'x-razorpay-event-id': 'evt_e2e_1',
        },
      })
    ).status(),
  ).toBe(401);
  expect(
    (
      await request.post('/api/webhooks/razorpay', {
        data: body,
        headers: {
          ...headers,
          'x-razorpay-signature': sign(body),
          'x-razorpay-event-id': 'bad id',
        },
      })
    ).status(),
  ).toBe(400);
  expect(
    (
      await request.post('/api/webhooks/razorpay', {
        data: body,
        headers: {
          ...headers,
          'x-razorpay-signature': sign(body),
          'x-razorpay-event-id': `evt_e2e_${Date.now()}`,
        },
      })
    ).status(),
  ).toBe(200);
});

test('recharge, ledger, receipt, refund request and subscription', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'journey runs once');
  test.setTimeout(180_000);
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': '198.51.100.51' });
  const { secret } = await readyOwner(page, 'Bina Billing');

  // Wallet (UX 5.9): zero balances, synthetic prices clearly labelled.
  await page.getByRole('link', { name: 'Billing' }).click();
  await expect(page.getByRole('heading', { name: 'Billing' })).toBeVisible();
  await expect(page.getByTestId('available-balance')).toHaveText('₹0.00');
  await expect(page.getByText('Synthetic: dev/test only')).toBeVisible();
  await axeClean(page);

  // Recharge ₹1,000 with GST shown separately; never "credited" before the server confirms.
  await page.getByRole('link', { name: 'Recharge' }).click();
  await page.getByRole('button', { name: '₹1,000' }).click();
  await expect(page.getByText('₹1,180.00')).toBeVisible();
  await page.getByRole('button', { name: 'Continue to payment' }).click();
  await expect(page.getByRole('heading', { name: 'Test payment (simulated)' })).toBeVisible();
  await axeClean(page);
  await page.getByRole('button', { name: 'Pay ₹1,180.00' }).click();
  await expect(page.getByText('₹1,000.00 credited to your wallet.')).toBeVisible({
    timeout: 30_000,
  });

  // A payment whose confirmation webhook never arrives is still credited (API check, BILL-011).
  await page.getByRole('button', { name: 'Start a new recharge' }).click();
  await page.getByLabel('Amount (₹) (required)').fill('500');
  await page.getByRole('button', { name: 'Continue to payment' }).click();
  await page.getByRole('button', { name: 'Pay, confirmation delayed' }).click();
  await expect(page.getByText('₹500.00 credited to your wallet.')).toBeVisible({ timeout: 30_000 });

  await page.goto('/app/billing');
  await expect(page.getByTestId('available-balance')).toHaveText('₹1,500.00');

  // Ledger with filters and CSV export (BILL-018).
  await page.getByRole('link', { name: 'Ledger' }).first().click();
  await expect(page.getByRole('cell', { name: 'Recharge', exact: true })).toHaveCount(2);
  await axeClean(page);
  const csv = await page.request.get('/app/billing/ledger/export');
  expect(csv.status()).toBe(200);
  expect(await csv.text()).toContain('RECHARGE_CREDIT,Recharge,1000.00');

  // Payments: receipt (non-tax, BILL-026) and a refund request with re-auth (BILL-019).
  await page.getByRole('link', { name: 'Payments' }).click();
  await axeClean(page);
  await page.getByRole('link', { name: 'Receipt' }).first().click();
  await expect(page.getByRole('heading', { name: 'Payment receipt' })).toBeVisible();
  await expect(
    page.getByText('This is a payment receipt, not a tax invoice.', { exact: false }),
  ).toBeVisible();
  await page.goBack();
  await page.getByRole('button', { name: 'Request refund…' }).first().click();
  await page.getByLabel('Amount from wallet (₹) (required)').fill('100');
  await page.getByLabel('Reason (required)').fill('Testing the refund request');
  await page.getByRole('button', { name: 'Request refund', exact: true }).click();
  await expect(page.getByRole('dialog', { name: /Confirm it/ })).toBeVisible();
  await page.getByRole('dialog').getByLabel('Password').fill(PASSWORD);
  await page.getByRole('dialog').getByLabel('Authenticator code').fill(totp(secret));
  await page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click();
  await expect(
    page.getByText('Refund requested. A platform administrator will review it.'),
  ).toBeVisible();

  // Subscription: first payment activates it (BILL-003, ADR-009); credits are never used.
  await page.goto('/app/billing/subscription');
  await expect(page.getByText('Waiting for first payment')).toBeVisible();
  await axeClean(page);
  await page.getByRole('button', { name: 'Continue to payment' }).click();
  await page.getByRole('button', { name: 'Pay ₹2,358.82' }).click();
  await expect(page.getByText('Payment received. Your subscription is active.')).toBeVisible({
    timeout: 30_000,
  });
  await page.reload();
  await expect(page.getByText('Active', { exact: true })).toBeVisible();
  await page.goto('/app/billing');
  await expect(page.getByTestId('available-balance')).toHaveText('₹1,500.00');
});

test('billing pages fit a 360 px screen', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile-360', 'mobile layout check');
  test.setTimeout(120_000);
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': '198.51.100.52' });
  await readyOwner(page, 'Mina Mobile');
  for (const path of [
    '/app/billing',
    '/app/billing/recharge',
    '/app/billing/ledger',
    '/app/billing/subscription',
  ]) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow, path).toBeLessThanOrEqual(0);
    await axeClean(page);
  }
});
