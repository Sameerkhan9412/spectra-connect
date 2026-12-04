import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

test('home page renders the configured brand and test-mode notice', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Spectra Connect');
  await expect(page.getByRole('note')).toContainText('Test mode');
  await expect(page.getByText('₹1,999.00')).toBeVisible();
  await expect(page).toHaveTitle('Spectra Connect');
});

test('no serious or critical accessibility violations (NFR-009)', async ({ page }) => {
  await page.goto('/');
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const serious = results.violations.filter(
    (v) => v.impact === 'serious' || v.impact === 'critical',
  );
  expect(serious, JSON.stringify(serious.map((v) => v.id))).toEqual([]);
});

test('no horizontal scroll at the current viewport (NFR-010)', async ({ page }) => {
  await page.goto('/');
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});

test('skip link is the first focusable element', async ({ page }) => {
  await page.goto('/');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to main content' })).toBeFocused();
});

test('health endpoints and security headers (NFR-018, SEC-003)', async ({ request }) => {
  const live = await request.get('/api/health/live');
  expect(live.status()).toBe(200);
  expect(await live.json()).toEqual({ status: 'ok' });

  const ready = await request.get('/api/health/ready');
  expect(ready.status()).toBe(200);

  const home = await request.get('/');
  const h = home.headers();
  expect(h['x-content-type-options']).toBe('nosniff');
  expect(h['x-frame-options']).toBe('DENY');
  expect(h['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(h['x-powered-by']).toBeUndefined();
});

test('6d: pages send a fresh nonce CSP and nothing is blocked by it (SEC-003)', async ({
  page,
}) => {
  const violations: string[] = [];
  page.on('console', (m) => {
    if (/Content Security Policy|Refused to (load|execute|apply|frame|connect)/i.test(m.text()))
      violations.push(m.text().slice(0, 200));
  });
  const policies: string[] = [];
  for (const path of ['/', '/login', '/design']) {
    const res = await page.goto(path);
    const csp = (await res!.allHeaders())['content-security-policy'] ?? '';
    expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
    policies.push(csp);
  }
  expect(new Set(policies).size).toBe(policies.length); // a new nonce per request
  // Hydration works under the policy: the skip link is interactive.
  await page.goto('/');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to main content' })).toBeFocused();
  expect(violations).toEqual([]);
});
