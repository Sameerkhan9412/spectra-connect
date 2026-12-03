import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { readyOwner } from './helpers';

/** 5g journeys: shared inbox on the mock provider. Synthetic data only. */

async function axeClean(page: Page) {
  const r = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious, JSON.stringify(serious.map((v) => v.id))).toEqual([]);
}

async function payAndRecharge(page: Page) {
  await page.goto('/app/billing/subscription');
  await page.getByRole('button', { name: 'Continue to payment' }).click();
  await page
    .getByRole('button', { name: /^Pay ₹/ })
    .first()
    .click();
  await expect(page.getByText('Payment received. Your subscription is active.')).toBeVisible({
    timeout: 30_000,
  });
  await page.goto('/app/billing/recharge');
  await page.getByRole('button', { name: 'Continue to payment' }).click();
  await page
    .getByRole('button', { name: /^Pay ₹/ })
    .first()
    .click();
  await expect(page.getByText('₹500.00 credited to your wallet.')).toBeVisible({ timeout: 30_000 });
}

test('inbox: customer writes, agent replies within the window, note, resolve', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'journey runs once');
  test.setTimeout(180_000);
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': '198.51.100.71' });
  await readyOwner(page, 'Ina Inbox');
  await payAndRecharge(page);
  await page.goto('/app/settings/whatsapp');
  await page.getByRole('button', { name: 'Connect test number' }).click();
  await expect(page.getByText('Can send')).toBeVisible();

  // A customer writes in (simulated in test mode); it appears without a reload (realtime).
  await page.getByRole('link', { name: 'Inbox' }).click();
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
  await axeClean(page);
  await page.getByRole('button', { name: 'Simulate a customer message' }).click();
  await page.getByLabel('Profile name').fill('Asha Verma');
  await page.getByLabel('Message text').fill('Is the blue one in stock?');
  await page.getByRole('button', { name: 'Send as customer' }).click();
  const item = page.getByRole('button', { name: /Asha Verma/ });
  await expect(item).toBeVisible({ timeout: 20_000 });
  await item.click();
  await expect(page.getByTestId('window-state')).toContainText('Window open');
  await expect(page.getByText('Is the blue one in stock?').last()).toBeVisible();
  await expect(page.getByText(/Up to ₹0\.10 from credits/)).toBeVisible();
  await axeClean(page);

  // Reply (BILL-029: reserved, then charged on delivery).
  await page.getByLabel('Message', { exact: true }).fill('Yes! Size M and L are available.');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText(/Delivered ✓✓/)).toBeVisible({ timeout: 30_000 });

  // Internal note, never sent (INBOX-005); assignment; resolve (INBOX-009).
  await page.getByLabel('Internal note').check();
  await page.getByLabel('Internal note', { exact: true }).last().fill('Prefers cash on delivery');
  await page.getByRole('button', { name: 'Add note' }).click();
  await expect(page.getByText('Prefers cash on delivery')).toBeVisible();
  await page.getByLabel('Assign to').selectOption({ label: 'Ina Inbox' });
  await page.getByRole('button', { name: 'Resolve' }).click();
  await expect(page.getByRole('button', { name: 'Reopen' })).toBeVisible();

  await page.goto('/app/billing');
  await expect(page.getByTestId('available-balance')).toHaveText('₹499.90');
});

test('inbox fits a 360 px screen', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile-360', 'mobile layout check');
  test.setTimeout(120_000);
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': '198.51.100.72' });
  await readyOwner(page, 'Mo Inbox');
  await page.goto('/app/inbox');
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await axeClean(page);
});
