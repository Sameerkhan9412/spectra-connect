import AxeBuilder from '@axe-core/playwright';
import { CloudinaryStorage, parseCloudinaryUrl } from '@spectra/media';
import { syntheticClip } from '@spectra/media/synthetic';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { MongoClient } from 'mongodb';
import { E2E_ENV } from '../e2e/env';
import { readyOwner } from '../e2e/helpers';

/**
 * 6e close-out: media journeys in a real browser, real Cloudinary free account, synthetic accounts
 * and files only (FFmpeg test patterns, a generated PNG and PDF). The scanner is simulated (R58).
 * Every object created is removed by the app or, at the end, by this test, and verified gone.
 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const PDF = Buffer.from('%PDF-1.4\n% synthetic test brochure\n');
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
const OUTAGE = 'SPECTRA-MOCK-SCANNER-OUTAGE';

async function axeClean(page: Page) {
  const r = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious, JSON.stringify(serious.map((v) => v.id))).toEqual([]);
}

/** A browser context whose requests to the app (only) carry a distinct client IP for rate limits. */
async function contextAt(browser: Browser, ip: string) {
  const ctx = await browser.newContext();
  await ctx.route(`${E2E_ENV.APP_BASE_URL}/**`, (route) =>
    route.continue({ headers: { ...route.request().headers(), 'x-forwarded-for': ip } }),
  );
  return ctx;
}

const item = (page: Page, name: string) => page.getByTestId('media-item').filter({ hasText: name });

async function upload(page: Page, name: string, mimeType: string, buffer: Buffer) {
  await page.getByLabel('Upload a file').setInputFiles({ name, mimeType, buffer });
}

test('media on real Cloudinary: upload, preview, rejection, quarantine, isolation, deletion', async ({
  browser,
}) => {
  test.setTimeout(480_000);
  const ctxA = await contextAt(browser, '198.51.100.141');
  const a = await ctxA.newPage();
  await readyOwner(a, 'Cleo Cloud');
  await a.goto('/app/media');
  await expect(a.getByRole('heading', { name: 'Media' })).toBeVisible();
  const cspErrors: string[] = [];
  a.on('console', (m) => {
    if (/Content Security Policy/i.test(m.text())) cspErrors.push(m.text());
  });

  // Image: uploaded straight to Cloudinary from the browser, scanned, previewed through our route.
  await upload(a, 'banner.png', 'image/png', PNG);
  await expect(item(a, 'banner.png').getByText('Ready')).toBeVisible({ timeout: 60_000 });
  await item(a, 'banner.png')
    .getByRole('button', { name: /Preview/ })
    .click();
  const dialog = a.getByRole('dialog', { name: 'Preview of banner.png' });
  const imgUrl = (await dialog.getByRole('img', { name: 'banner.png' }).getAttribute('src'))!;
  const imgRes = await a.request.get(imgUrl);
  expect(imgRes.status()).toBe(200);
  expect(imgRes.headers()['content-type']).toBe('image/png');
  expect(imgRes.headers()['x-content-type-options']).toBe('nosniff');
  expect(imgRes.headers()['cache-control']).toContain('no-store');
  expect(imgUrl.startsWith('/api/media/')).toBe(true); // never a Cloudinary URL
  await axeClean(a);
  await dialog.getByRole('button', { name: 'Close' }).click();

  // PDF and video (MP4 and 3GP, generated with FFmpeg).
  await upload(a, 'terms.pdf', 'application/pdf', PDF);
  await expect(item(a, 'terms.pdf').getByText('Ready')).toBeVisible({ timeout: 60_000 });
  await upload(a, 'promo.mp4', 'video/mp4', syntheticClip('mp4'));
  await expect(item(a, 'promo.mp4').getByText('Ready')).toBeVisible({ timeout: 90_000 });
  await item(a, 'promo.mp4')
    .getByRole('button', { name: /Preview/ })
    .click();
  await expect(
    a.getByRole('dialog', { name: 'Preview of promo.mp4' }).locator('video'),
  ).toBeVisible();
  await a
    .getByRole('dialog', { name: 'Preview of promo.mp4' })
    .getByRole('button', { name: 'Close' })
    .click();
  await upload(a, 'clip.3gp', 'video/3gpp', syntheticClip('3gp'));
  await expect(item(a, 'clip.3gp').getByText('Ready')).toBeVisible({ timeout: 90_000 });

  // Invalid files: a type that is never accepted (client rule), malware (simulated scanner), and
  // and a file whose bytes do not match its name.
  await upload(
    a,
    'logo.svg',
    'image/svg+xml',
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
  );
  await expect(a.getByText(/Use a JPG or PNG image/)).toBeVisible();
  await upload(a, 'invoice.pdf', 'application/pdf', Buffer.concat([PDF, Buffer.from(EICAR)]));
  await expect(item(a, 'invoice.pdf').getByText('Rejected: Malware detected')).toBeVisible({
    timeout: 60_000,
  });
  // A PNG named .pdf: the signed upload only allows pdf, so Cloudinary itself refuses it (400)
  // and nothing is stored or listed.
  await upload(a, 'fake.pdf', 'application/pdf', PNG);
  await expect(
    a.getByText('The upload failed or the file type does not match its content.'),
  ).toBeVisible({ timeout: 60_000 });
  await expect(item(a, 'fake.pdf')).toHaveCount(0);

  // Quarantine: while the scanner is down the file stays "Checking file" and cannot be opened.
  await upload(a, 'pending.pdf', 'application/pdf', Buffer.concat([PDF, Buffer.from(OUTAGE)]));
  await expect(item(a, 'pending.pdf').getByText('Checking file')).toBeVisible({ timeout: 60_000 });
  await expect(item(a, 'pending.pdf').getByRole('button', { name: /Open/ })).toHaveCount(0);
  await expect(item(a, 'pending.pdf').getByText('Checking file')).toBeVisible(); // still, a moment later
  expect(cspErrors).toEqual([]);

  // Authenticated access and cross-tenant prevention.
  const anon = await browser.newContext();
  expect(
    (
      await anon.request.get(new URL(imgUrl, E2E_ENV.APP_BASE_URL).toString(), { maxRedirects: 0 })
    ).status(),
  ).not.toBe(200);
  const ctxB = await contextAt(browser, '198.51.100.142');
  const b = await ctxB.newPage();
  await readyOwner(b, 'Bram Other');
  expect((await b.request.get(imgUrl)).status()).toBe(404);
  await b.goto('/app/media');
  await expect(b.getByText('No files yet.')).toBeVisible();
  await anon.close();
  await ctxB.close();

  // Deletion: removed from the library, no longer served.
  await item(a, 'banner.png')
    .getByRole('button', { name: /Delete/ })
    .click();
  await a.getByRole('button', { name: 'Delete file' }).click();
  await expect(item(a, 'banner.png')).toHaveCount(0, { timeout: 30_000 });
  await expect
    .poll(async () => (await a.request.get(imgUrl)).status(), { timeout: 30_000 })
    .not.toBe(200);

  // Audio goes through the inbox attachment path (the library takes images, video and PDF only).
  await a.goto('/app/billing/subscription');
  await a.getByRole('button', { name: 'Continue to payment' }).click();
  await a
    .getByRole('button', { name: /^Pay ₹/ })
    .first()
    .click();
  await expect(a.getByText('Payment received. Your subscription is active.')).toBeVisible({
    timeout: 30_000,
  });
  await a.goto('/app/billing/recharge');
  await a.getByRole('button', { name: 'Continue to payment' }).click();
  await a
    .getByRole('button', { name: /^Pay ₹/ })
    .first()
    .click();
  await expect(a.getByText('₹500.00 credited to your wallet.')).toBeVisible({ timeout: 30_000 });
  await a.goto('/app/settings/whatsapp');
  await a.getByRole('button', { name: 'Connect test number' }).click();
  await expect(a.getByText('Can send')).toBeVisible();
  await a.goto('/app/inbox');
  await a.getByRole('button', { name: 'Simulate a customer message' }).click();
  await a.getByLabel('Profile name').fill('Dev Doshi');
  await a.getByLabel('Message text').fill('Can you send a voice note?');
  await a.getByRole('button', { name: 'Send as customer' }).click();
  await a.getByRole('button', { name: /Dev Doshi/ }).click({ timeout: 20_000 });
  for (const kind of ['mp3', 'ogg', 'm4a'] as const) {
    await a.getByLabel('Attach a file').setInputFiles({
      name: `note.${kind}`,
      mimeType: kind === 'mp3' ? 'audio/mpeg' : kind === 'ogg' ? 'audio/ogg' : 'audio/mp4',
      buffer: syntheticClip(kind),
    });
    await expect(a.getByTestId('attachment-state')).toContainText('ready to send', {
      timeout: 90_000,
    });
  }
  await axeClean(a);
  await ctxA.close();

  // Cleanup and verification against Cloudinary itself.
  const storage = new CloudinaryStorage(parseCloudinaryUrl(process.env.CLOUDINARY_URL ?? ''));
  const client = await MongoClient.connect(E2E_ENV.MONGODB_URI!);
  try {
    const assets = await client
      .db()
      .collection('media_assets')
      .find({}, { projection: { publicId: 1, resourceType: 1, status: 1 } })
      .toArray();
    expect(assets.length).toBeGreaterThanOrEqual(10);
    const refused = assets.filter((x) => x.status === 'rejected' || x.status === 'deleted');
    for (const x of refused) {
      await expect
        .poll(() => storage.getAsset(x.publicId as string, x.resourceType as 'image'), {
          timeout: 60_000,
          message: `${x.status} asset must already be gone from Cloudinary`,
        })
        .toBeNull();
    }
    for (const x of assets) {
      await storage
        .delete(x.publicId as string, x.resourceType as 'image' | 'video' | 'raw')
        .catch(() => undefined);
    }
    for (const x of assets) {
      expect(await storage.getAsset(x.publicId as string, x.resourceType as 'image')).toBeNull();
    }
    expect(assets.length).toBeGreaterThan(0); // cleanup verified above: every object is gone
  } finally {
    await client.close();
  }
});
