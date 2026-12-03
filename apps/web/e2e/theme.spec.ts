import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

/** CR-006 platform theme: accessibility and contrast in both colour schemes. */
for (const colorScheme of ['light', 'dark'] as const) {
  test.describe(`${colorScheme} mode`, () => {
    test.use({ colorScheme });

    for (const path of ['/', '/design']) {
      test(`${path} has no serious/critical axe violations incl. colour contrast`, async ({
        page,
      }) => {
        await page.goto(path);
        const results = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
          .analyze();
        const serious = results.violations.filter(
          (v) => v.impact === 'serious' || v.impact === 'critical',
        );
        expect(serious, JSON.stringify(serious.map((v) => [v.id, v.nodes.length]))).toEqual([]);
      });
    }
  });
}

test('theme preview renders the inbox shell', async ({ page }) => {
  await page.goto('/design');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Theme preview');
  await expect(page.getByRole('list', { name: 'Conversations' })).toBeVisible();
});
