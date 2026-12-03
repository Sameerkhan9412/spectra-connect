import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { readyOwner } from './helpers';

/** 5f journeys: a campaign end to end on the mock provider and mock payments. Synthetic data only. */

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

async function connectAndTemplate(page: Page) {
  await page.goto('/app/settings/whatsapp');
  await page.getByRole('button', { name: 'Connect test number' }).click();
  await expect(page.getByText('Can send')).toBeVisible();
  await page.goto('/app/templates/new');
  await page.getByLabel('Name (required)').fill('order_update');
  await page.getByLabel('Message').fill('Hi {{1}}, your order {{2}} is on its way.');
  await page.getByLabel('Sample for {{1}}').fill('Asha');
  await page.getByLabel('Sample for {{2}}').fill('A-1');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Draft saved.')).toBeVisible();
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await expect(page.getByText('Approved', { exact: true })).toBeVisible({ timeout: 20_000 });
}

async function addContact(page: Page, phone: string, name: string) {
  await page.goto('/app/contacts');
  await page.getByLabel('Phone').fill(phone);
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Add contact' }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
  await page.getByLabel('Tags').fill('vip');
  await page.getByRole('button', { name: 'Save details' }).click();
  await page.getByLabel('utility').check();
  await page.getByLabel('How did they agree?').fill('Ticked the WhatsApp box at checkout');
  await page.getByRole('button', { name: 'Record opt-in' }).click();
  await expect(page.getByText('Utility: opted in', { exact: true })).toBeVisible();
}

test('campaign: draft, review & cost, reserve and launch, live view until closed', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'journey runs once');
  test.setTimeout(240_000);
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': '198.51.100.61' });
  await readyOwner(page, 'Cami Campaigns');
  await payAndRecharge(page);
  await connectAndTemplate(page);
  await addContact(page, '98765 43210', 'Asha Verma');
  await addContact(page, '98765 43211', 'Ravi Kumar');

  // Draft with autosave (CAM-001).
  await page.goto('/app/campaigns');
  await axeClean(page);
  await page.getByLabel('New campaign name (required)').fill('Order updates');
  await page.getByRole('button', { name: 'Create campaign' }).click();
  await expect(page.getByRole('heading', { name: 'Campaign' })).toBeVisible();
  await page
    .getByLabel('Template (approved only)')
    .selectOption({ label: 'order_update (en) · utility' });
  await page.getByLabel('Contacts with any of these tags').fill('vip');
  await page.getByLabel('Source for {{2}}').selectOption('static');
  await page.getByLabel('Text for {{2}}').fill('A-1001');
  await expect(page.getByText(/Draft saved/)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('figure')).toContainText('your order A-1001 is on its way');
  await axeClean(page);

  // Eligibility and cost (CAM-002/003), then the money confirmation (CAM-006).
  await page.getByRole('button', { name: 'Check eligibility and cost' }).click();
  await expect(page.getByTestId('eligible-count')).toHaveText('2');
  await expect(page.getByTestId('estimate-total')).toHaveText('₹0.40');
  await page.getByRole('button', { name: 'Send now' }).click();
  await expect(page.getByText('Reserve ₹0.40 and start sending to 2 contacts?')).toBeVisible();
  await page.getByRole('button', { name: 'Reserve ₹0.40 and launch' }).click();

  // Live view: counters add up; the campaign closes once both deliveries are charged.
  await expect(page.getByTestId('campaign-counters')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Closed', { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('count-delivered')).toHaveText('2');
  await expect(page.getByTestId('charged')).toHaveText('₹0.40');
  await axeClean(page);

  await page.goto('/app/billing');
  await expect(page.getByTestId('available-balance')).toHaveText('₹499.60');
});

test('campaign list fits a 360 px screen', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile-360', 'mobile layout check');
  test.setTimeout(120_000);
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': '198.51.100.62' });
  await readyOwner(page, 'Mobi Campaigns');
  await page.goto('/app/campaigns');
  await page.getByLabel('New campaign name (required)').fill('Small screen');
  await page.getByRole('button', { name: 'Create campaign' }).click();
  await expect(page.getByRole('heading', { name: 'Campaign' })).toBeVisible();
  for (const path of ['/app/campaigns']) {
    await page.goto(path);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow, path).toBeLessThanOrEqual(0);
    await axeClean(page);
  }
});
