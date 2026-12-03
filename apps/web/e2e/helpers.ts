import { createHmac } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Page } from '@playwright/test';

const SINK = fileURLToPath(new URL('../.email-sink-e2e', import.meta.url)); // E2E_SINK_DIR

/** Latest dev-sink email for an address (the app never sends real email in tests). */
export async function lastEmailTo(to: string, subjectPart: string): Promise<{ url: string }> {
  for (let i = 0; i < 40; i++) {
    const files = (await readdir(SINK).catch(() => [] as string[])).sort().reverse();
    for (const f of files) {
      const msg = JSON.parse(await readFile(path.join(SINK, f), 'utf8')) as {
        to: string;
        subject: string;
        url: string;
      };
      if (msg.to === to.toLowerCase() && msg.subject.includes(subjectPart)) return msg;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`no "${subjectPart}" email for ${to}`);
}

export function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.test`;
}

/** RFC 6238 TOTP from a base32 secret (independent of the app's implementation). */
export function totp(base32: string, now = Date.now()): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of base32.replace(/=+$/, '').toUpperCase())
    bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / 30)));
  const h = createHmac('sha1', key).update(counter).digest();
  const offset = h[h.length - 1]! & 0xf;
  return ((h.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0');
}

export const PASSWORD = 'a long and memorable passphrase';

export async function signUpAndVerify(page: Page, name: string, email: string) {
  await page.goto('/signup');
  await page.getByLabel('Your name').fill(name);
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: false }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText('If this email can be used')).toBeVisible();
  const mail = await lastEmailTo(email, 'Verify your email');
  await page.goto(mail.url);
  await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible();
}

export async function signIn(page: Page, email: string, password = PASSWORD) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

/** Creates a verified owner with an organization and two-factor enabled; leaves the page on /app. */
export async function readyOwner(
  page: Page,
  name = 'Olivia Owner',
): Promise<{ email: string; secret: string }> {
  const email = uniqueEmail('owner');
  await signUpAndVerify(page, name, email);
  await signIn(page, email);
  await expect(page).toHaveURL(/\/onboarding/);
  await page.getByLabel('Business name').fill(`${name} Retail`);
  await page.getByRole('button', { name: 'Create organization' }).click();
  await expect(page).toHaveURL(/\/mfa\/setup/);
  await page.getByLabel('Confirm your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Continue' }).click();
  const secret = (await page.getByTestId('totp-secret').textContent())!.trim();
  await page.getByLabel('6-digit code from the app').fill(totp(secret));
  await page.getByRole('button', { name: 'Verify and turn on' }).click();
  await page.getByLabel('I have saved my recovery codes').check();
  await page.getByRole('button', { name: 'Finish' }).click();
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  return { email, secret };
}
