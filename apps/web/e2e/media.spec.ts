import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { readyOwner } from './helpers';

/** 5h journeys: media library and inbox attachments on mock storage and the mock scanner. */

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
// The EICAR anti-malware test string: harmless, flagged by every scanner (and the mock).
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
const PDF = Buffer.from('%PDF-1.4\n% synthetic test brochure\n');

async function axeClean(page: Page) {
  const r = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious, JSON.stringify(serious.map((v) => v.id))).toEqual([]);
}

test('media library: upload, scan, preview; malware is rejected', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'journey runs once');
  test.setTimeout(120_000);
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': '198.51.100.81' });
  await readyOwner(page, 'Meg Media');
  await page.getByRole('link', { name: 'Media' }).click();
  await expect(page.getByRole('heading', { name: 'Media' })).toBeVisible();
  await axeClean(page);

  await page
    .getByLabel('Upload a file')
    .setInputFiles({ name: 'banner.png', mimeType: 'image/png', buffer: PNG });
  const item = page.getByTestId('media-item').filter({ hasText: 'banner.png' });
  await expect(item.getByText('Ready')).toBeVisible({ timeout: 30_000 });
  await item.getByRole('button', { name: /Preview/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Preview of banner.png' });
  await expect(dialog.getByRole('img', { name: 'banner.png' })).toBeVisible();
  // The file is served only through the authorized route, as a PNG.
  const res = await page.request.get(
    (await dialog.getByRole('img', { name: 'banner.png' }).getAttribute('src'))!,
  );
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toBe('image/png');
  expect(res.headers()['x-content-type-options']).toBe('nosniff');
  await dialog.getByRole('button', { name: 'Close' }).click();

  await page.getByLabel('Upload a file').setInputFiles({
    name: 'invoice.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.concat([PDF, Buffer.from(EICAR)]),
  });
  const bad = page.getByTestId('media-item').filter({ hasText: 'invoice.pdf' });
  await expect(bad.getByText('Rejected: Malware detected')).toBeVisible({ timeout: 30_000 });
  await expect(bad.getByRole('button', { name: /Open/ })).toHaveCount(0);

  // Client-side check for types that are never accepted.
  await page.getByLabel('Upload a file').setInputFiles({
    name: 'logo.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
  });
  await expect(page.getByText(/Use a JPG or PNG image/)).toBeVisible();
  await axeClean(page);
});

test('inbox attachment: uploaded, checked, sent and delivered', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'journey runs once');
  test.setTimeout(180_000);
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': '198.51.100.82' });
  await readyOwner(page, 'Ari Attach');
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
  await page.goto('/app/settings/whatsapp');
  await page.getByRole('button', { name: 'Connect test number' }).click();
  await expect(page.getByText('Can send')).toBeVisible();

  await page.goto('/app/inbox');
  await page.getByRole('button', { name: 'Simulate a customer message' }).click();
  await page.getByLabel('Profile name').fill('Dev Doshi');
  await page.getByLabel('Message text').fill('Can you send the brochure?');
  await page.getByRole('button', { name: 'Send as customer' }).click();
  await page.getByRole('button', { name: /Dev Doshi/ }).click({ timeout: 20_000 });

  await page
    .getByLabel('Attach a file')
    .setInputFiles({ name: 'brochure.pdf', mimeType: 'application/pdf', buffer: PDF });
  await expect(page.getByTestId('attachment-state')).toContainText('ready to send', {
    timeout: 30_000,
  });
  await page.getByLabel('Message', { exact: true }).fill('Here is our brochure');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('link', { name: /brochure\.pdf/ })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/Delivered ✓✓/)).toBeVisible({ timeout: 30_000 });
  await axeClean(page);
});

test('media library fits a 360 px screen', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile-360', 'mobile layout check');
  test.setTimeout(120_000);
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': '198.51.100.83' });
  await readyOwner(page, 'Mo Media');
  await page.goto('/app/media');
  await expect(page.getByRole('heading', { name: 'Media' })).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await axeClean(page);
});
