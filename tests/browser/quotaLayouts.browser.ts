import { expect, test, type Page } from '@playwright/test';
import { buildFixtureDashboard, dismissToasts, openQuota } from './quotaHarness';

const layoutButton = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const pressed = (page: Page, name: string) =>
  expect(layoutButton(page, name)).toHaveAttribute('aria-pressed', 'true');
const hash = (page: Page) => page.evaluate(() => window.location.hash);
const go = (page: Page, to: string) =>
  page.evaluate((next) => {
    window.location.hash = next;
  }, to);
const LAYOUTS = [
  ['Overview', 'overview'],
  ['Timeline', 'timeline'],
  ['Side by side', 'columns'],
] as const;

test('the toggle switches layouts in place, keeps the other settings, and remembers the last one', async ({
  page,
}) => {
  await openQuota(page, buildFixtureDashboard());
  await pressed(page, 'Overview');
  await expect(page.getByRole('heading', { name: /Gemini runs out/ })).toBeVisible();

  await layoutButton(page, 'Burn rate').click();
  await layoutButton(page, 'Timeline').click();
  await pressed(page, 'Timeline');
  await pressed(page, 'Burn rate');
  await expect(page.locator('article[data-layout="timeline"]')).toHaveCount(3);
  await expect.poll(() => hash(page)).toContain('layout=timeline');
  expect(await hash(page)).toContain('mode=burn');

  // Back on the plain address, the page opens the layout used last.
  await go(page, '#/dashboard');
  await expect(page.locator('article[data-layout]')).toHaveCount(0);
  await go(page, '#/quota');
  await pressed(page, 'Timeline');
  await expect(page.locator('article[data-layout="timeline"]')).toHaveCount(3);
});

test('a link followed while the page is open is not overwritten by the view it replaces', async ({
  page,
}) => {
  await openQuota(page, buildFixtureDashboard());
  await pressed(page, 'Overview');
  await go(page, '#/quota?layout=columns&mode=burn');
  await pressed(page, 'Side by side');
  await pressed(page, 'Burn rate');
  await expect(page.locator('article[data-layout="columns"]')).toHaveCount(3);
  // Long enough for a late write of the old view to land.
  await page.waitForTimeout(500);
  expect(await hash(page)).toBe('#/quota?layout=columns&mode=burn');
});

test('Timeline reads every lane at one moment, by pointer and keyboard, clear of an opened row', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openQuota(page, buildFixtureDashboard());
  await dismissToasts(page);
  await layoutButton(page, 'Timeline').click();
  const view = page.getByRole('region', { name: 'Timeline', exact: true });
  const lane = page.locator('article[data-layout="timeline"] svg[role="img"]').first();
  const box = (await lane.boundingBox())!;
  const readout = view.locator('[class*="readout"]');
  for (const share of [0.05, 0.5, 0.98]) {
    await page.mouse.move(box.x + box.width * share, box.y + box.height / 2);
    await expect(readout).toContainText('All pools');
    await expect(readout).toContainText('Gemini');
    const shown = (await readout.boundingBox())!;
    expect(shown.x).toBeGreaterThanOrEqual(box.x - 1);
    expect(shown.x + shown.width).toBeLessThanOrEqual(box.x + box.width + 1);
  }
  // Over an opened account's details there is no time axis to read.
  await page.locator('article summary').first().click();
  const details = page.locator('details[open] > :not(summary)').first();
  await details.hover();
  await expect(readout).toHaveCount(0);

  const slider = view.getByRole('slider');
  await slider.focus();
  const before = await slider.getAttribute('aria-valuetext');
  await page.keyboard.press('ArrowRight');
  await expect(readout).toBeVisible();
  expect(await slider.getAttribute('aria-valuetext')).not.toBe(before);
});

test('no layout overflows sideways at phone, laptop or desktop width', async ({ page }) => {
  await openQuota(page, buildFixtureDashboard(true));
  await dismissToasts(page);
  for (const width of [390, 700, 900, 1100, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const [name, layout] of LAYOUTS) {
      await layoutButton(page, name).click();
      await expect(page.locator(`article[data-layout="${layout}"]`)).toHaveCount(6);
      await page.locator('article summary').first().click();
      const over = await page.evaluate(() => {
        const edge = document.documentElement.clientWidth;
        return [...document.querySelectorAll('main article *, main section *')]
          .filter((element) => {
            const { left, right, width: wide } = element.getBoundingClientRect();
            return wide > 1 && !element.closest('svg') && (right > edge + 1 || left < -1);
          })
          .map((element) => element.className);
      });
      expect(over, `${layout} at ${width}px`).toEqual([]);
      // The card clips what doesn't fit it, so the page's own width can't show a cut-off line.
      const cut = await page.evaluate(() => {
        const card = document.querySelector('section[aria-label="What happens next"]');
        const edge = card?.getBoundingClientRect().right ?? 0;
        return [...(card?.querySelectorAll('*') ?? [])]
          .filter((element) => element.getBoundingClientRect().right > edge)
          .map((element) => element.textContent);
      });
      expect(cut, `${layout} summary at ${width}px`).toEqual([]);
      await page.locator('article summary').first().click();
    }
  }
});

test('the outlined refresh pill stays in reach on phones while the page scrolls', async ({
  page,
}) => {
  await openQuota(page, buildFixtureDashboard());
  await dismissToasts(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const pill = page.locator('.floating-actions');
  for (const path of ['#/quota', '#/dashboard', '#/config']) {
    await go(page, path);
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
    await page.mouse.move(200, 500);
    await page.mouse.wheel(0, 600);
    await expect(pill).toBeInViewport({ ratio: 1 });
    await expect(pill).toHaveCSS('border-top-width', '1px');
    expect((await pill.boundingBox())!.y).toBeLessThan(40);
  }
  await pill.locator('.language-menu button').first().click();
  await expect(page.locator('.language-menu-popover')).toBeInViewport({ ratio: 1 });
});
