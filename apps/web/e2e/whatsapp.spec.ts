import { createHmac } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { E2E_META_APP_SECRET, E2E_WEBHOOK_VERIFY_TOKEN } from './env';
import { PASSWORD, readyOwner, totp } from './helpers';

/** 5d journeys: WhatsApp connection (mock), templates, signed webhooks. Synthetic data only. */

async function axeClean(page: Page) {
  const r = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious, JSON.stringify(serious.map((v) => v.id))).toEqual([]);
}

const sign = (body: string) =>
  `sha256=${createHmac('sha256', E2E_META_APP_SECRET).update(body).digest('hex')}`;

test('webhook endpoint: handshake and signature are enforced (WA-006)', async ({ request }) => {
  const ok = await request.get(
    `/api/webhooks/meta?hub.mode=subscribe&hub.verify_token=${E2E_WEBHOOK_VERIFY_TOKEN}&hub.challenge=4242`,
  );
  expect(ok.status()).toBe(200);
  expect(await ok.text()).toBe('4242');
  const bad = await request.get(
    '/api/webhooks/meta?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1',
  );
  expect(bad.status()).toBe(403);

  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
  const unsigned = await request.post('/api/webhooks/meta', {
    data: body,
    headers: { 'content-type': 'application/json' },
  });
  expect(unsigned.status()).toBe(401);
  const forged = await request.post('/api/webhooks/meta', {
    data: body,
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': `sha256=${'0'.repeat(64)}`,
    },
  });
  expect(forged.status()).toBe(401);
  const signed = await request.post('/api/webhooks/meta', {
    data: body,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
  });
  expect(signed.status()).toBe(200);
});

test('connect a test number, create and submit templates, STOP by webhook, disconnect with re-auth', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'journey runs once');
  test.setTimeout(180_000);
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': '198.51.100.41' });
  const { secret } = await readyOwner(page, 'Wendy WhatsApp');

  // Connect the simulated number (WA-003 dev, WA-009 health).
  await page.goto('/app/settings/whatsapp');
  await expect(page.getByText('Test mode: a simulated provider is in use.')).toBeVisible();
  await axeClean(page);
  await page.getByRole('button', { name: 'Connect test number' }).click();
  await expect(page.getByRole('heading', { name: /^\+1 555 01\d\d$/ })).toBeVisible();
  await expect(page.getByText('Can send')).toBeVisible();
  await axeClean(page);
  const phoneNumberId = (await page.getByTestId('phone-number-id').textContent())!.trim();

  // Create a template with live preview (TPL-001/002), submit, approved by the mock (TPL-003).
  await page.goto('/app/templates');
  await page.getByRole('link', { name: 'New template' }).click();
  await page.getByLabel('Name (required)').fill('order_shipped');
  await page.getByLabel('Message').fill('Hi {{1}}, your order {{2}} has shipped.');
  await page.getByLabel('Sample for {{1}}').fill('Asha');
  await page.getByLabel('Sample for {{2}}').fill('A-1001');
  await page.getByLabel('Footer (optional)').fill('Reply STOP to opt out');
  await expect(page.getByRole('figure')).toContainText('Hi Asha, your order A-1001 has shipped.');
  await axeClean(page);
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Draft saved.')).toBeVisible();
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await expect(page.getByText('Approved', { exact: true })).toBeVisible({ timeout: 20_000 });

  // A template the mock rejects shows the reason and can be edited again.
  await page.goto('/app/templates/new');
  await page.getByLabel('Name (required)').fill('promo_reject');
  await page.getByLabel('Category').selectOption('marketing');
  await page.getByLabel('Message').fill('Big sale this weekend!');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await expect(page.getByText(/WhatsApp rejected this template \(INVALID_FORMAT\)/)).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByRole('link', { name: 'Edit' })).toBeVisible();

  // A contact who replies STOP is opted out by the signed webhook (CRM-009), via the worker.
  await page.goto('/app/contacts');
  await page.getByLabel('Phone').fill('+91 98765 00011');
  await page.getByLabel('Name', { exact: true }).fill('Sam Stop');
  await page.getByRole('button', { name: 'Add contact' }).click();
  await expect(page.getByRole('heading', { name: 'Sam Stop' })).toBeVisible();
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        // No WABA ID: a wrong one would be quarantined as a mismatch (WA-008).
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: phoneNumberId },
              contacts: [{ wa_id: '919876500011' }],
              messages: [
                {
                  from: '919876500011',
                  id: `wamid.E2E${Date.now()}`,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: 'text',
                  text: { body: 'STOP' },
                },
              ],
            },
          },
        ],
      },
    ],
  });
  const res = await page.request.post('/api/webhooks/meta', {
    data: body,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
  });
  expect(res.status()).toBe(200);
  await expect(async () => {
    await page.reload();
    await expect(page.getByText('This contact opted out.')).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 20_000 });

  // Disconnect needs typed confirmation and re-authentication (WA-010, AUTH-010).
  await page.goto('/app/settings/whatsapp');
  await page.getByRole('button', { name: 'Disconnect…' }).click();
  await page.getByLabel('Type DISCONNECT to confirm').fill('DISCONNECT');
  await page.getByRole('button', { name: 'Disconnect number' }).click();
  await expect(page.getByRole('dialog', { name: /Confirm it/ })).toBeVisible();
  await page.getByRole('dialog').getByLabel('Password').fill(PASSWORD);
  await page.getByRole('dialog').getByLabel('Authenticator code').fill(totp(secret));
  await page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByText('Number disconnected. Message history is kept.')).toBeVisible();
  await expect(page.getByText('No number connected')).toBeVisible();
});
