import { expect, test } from '@playwright/test';
import { buildFixtureDashboard, openQuota } from './quotaHarness';

const NOW = Date.UTC(2026, 10, 26, 14, 0);
const HOUR = 3_600_000;

test('the page footer says when the history was last backed up, and why it is failing', async ({
  page,
}) => {
  await openQuota(page, buildFixtureDashboard(), {
    backup: {
      lastSuccessAtMs: NOW - 200 * HOUR,
      lastFailureAtMs: NOW - 9 * HOUR,
      lastError: 'Usage backup upload stalled',
    },
    restoreCheck: { lastSuccessAtMs: null, lastFailureAtMs: null, lastError: null },
  });
  const fact = page.locator('[data-backup]');
  await expect(fact).toHaveAttribute('data-backup', 'broken');
  await expect(fact).toContainText('History backup');
  await expect(fact).toContainText('Failing. Last good copy');
  await expect(fact).toContainText('Usage backup upload stalled');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await fact.scrollIntoViewIfNeeded();
    const box = (await fact.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(await fact.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    if (process.env.BACKUP_SHOTS)
      await page
        .locator('footer, dl')
        .filter({ has: fact })
        .first()
        .screenshot({ path: `${process.env.BACKUP_SHOTS}/backup-${width}.png` });
  }
});

test('a server without backup status shows no backup line and no error', async ({ page }) => {
  await openQuota(page, buildFixtureDashboard());
  await expect(page.getByText('Last collection attempt')).toBeAttached();
  await expect(page.locator('[data-backup]')).toHaveCount(0);
});
