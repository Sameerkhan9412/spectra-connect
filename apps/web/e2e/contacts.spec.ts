import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { readyOwner } from './helpers';

/** 5c journeys (J3): contacts, consent, import, export, erasure. Synthetic data only. */

async function axeClean(page: Page) {
  const r = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious, JSON.stringify(serious.map((v) => v.id))).toEqual([]);
}

test('contacts: add, consent, opt-out, import with consent, export, erase', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'journey runs once');
  test.setTimeout(150_000);
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': '198.51.100.31' });
  await readyOwner(page, 'Cora Contacts');

  // Add a contact (CRM-001): Indian number without +91 is normalised.
  await page.goto('/app/contacts');
  await axeClean(page);
  await page.getByLabel('Phone').fill('98765 43210');
  await page.getByLabel('Name', { exact: true }).fill('Asha Verma');
  await page.getByRole('button', { name: 'Add contact' }).click();
  await expect(page.getByRole('heading', { name: 'Asha Verma' })).toBeVisible();
  await expect(page.getByText('+919876543210')).toBeVisible();
  await axeClean(page);

  // Duplicate phone points to the existing contact (CRM-002).
  await page.goto('/app/contacts');
  await page.getByLabel('Phone').fill('+91 98765 43210');
  await page.getByRole('button', { name: 'Add contact' }).click();
  await expect(page.getByText('A contact with this phone number already exists')).toBeVisible();
  await page.getByRole('link', { name: 'Open the existing contact' }).click();

  // Opt-in needs evidence (CRM-008), then opt-out blocks everything (CRM-009).
  await page.getByLabel('utility').check();
  await page.getByLabel('How did they agree?').fill('Ticked the WhatsApp box at checkout');
  await page.getByRole('button', { name: 'Record opt-in' }).click();
  await expect(page.getByText('Consent recorded')).toBeVisible();
  await expect(page.getByText('Utility: opted in', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Record opt-out' }).click();
  await expect(page.getByText('This contact opted out.')).toBeVisible();

  // Import CSV with a consent declaration (CRM-003/005).
  const csvPath = path.join(tmpdir(), `contacts-${Date.now()}.csv`);
  writeFileSync(
    csvPath,
    'Name,Mobile,Email\nRavi,9123456789,ravi@example.test\nBad,12,\nNeha,9000000005,\n=SUM(1),9000000006,\n',
  );
  await page.goto('/app/contacts/import');
  await axeClean(page);
  await page.getByLabel('CSV file (required)').setInputFiles(csvPath);
  await page.getByLabel('utility').check();
  await page.getByLabel('Date consent was given').fill('2026-11-15');
  await page.getByLabel('Evidence').fill('Checkout checkbox v3');
  await page.getByRole('button', { name: 'Check file' }).click();
  await expect(page.getByRole('heading', { name: 'Review before importing' })).toBeVisible();
  await expect(page.getByText('Mobile', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Import 3 contacts/ }).click();
  // Runs in the worker; the page follows the job until it finishes.
  await expect(page.getByText('Imported 3, updated 0, skipped 0.')).toBeVisible({
    timeout: 20_000,
  });

  await page.goto('/app/contacts?scope=utility&status=opted_in');
  await expect(page.getByRole('link', { name: 'Ravi' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Neha' })).toBeVisible();

  // Export is prepared in the background, then downloaded once ready (CRM-012); formula cells
  // are neutralised (CRM-004).
  await page.goto('/app/contacts');
  await page.getByRole('button', { name: 'Export CSV' }).click();
  const download = page.getByRole('link', { name: 'Download' }).first();
  await expect(download).toBeVisible({ timeout: 20_000 });
  const res = await page.request.get((await download.getAttribute('href'))!);
  expect(res.status()).toBe(200);
  expect(res.headers()['cache-control']).toContain('no-store');
  const body = await res.text();
  expect(body).toContain("'=SUM(1)");
  expect(body).toContain('+919123456789');
  expect((await page.request.get('/app/contacts/export/000000000000000000000000')).status()).toBe(
    404,
  );

  // Erase (CRM-013) with typed confirmation.
  await page.goto('/app/contacts?q=Ravi');
  await page.getByRole('link', { name: 'Ravi' }).click();
  await page.getByLabel('Type ERASE to confirm').fill('ERASE');
  await page.getByRole('button', { name: 'Erase contact' }).click();
  await expect(page.getByText('The contact was erased.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Ravi' })).toHaveCount(0);
});
