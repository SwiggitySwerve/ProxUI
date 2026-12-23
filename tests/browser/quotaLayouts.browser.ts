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
  for (const width of [390, 700, 900, 1100, 1440, 2240]) {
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
      // Labels are sized by estimate before they are drawn, so check the drawn ones stay apart.
      const touching = await page.evaluate(() =>
        [...document.querySelectorAll('section[aria-label="What happens next"] ol')].flatMap(
          (list) => {
            const boxes = [...list.children]
              .map((label) => ({ label, box: label.getBoundingClientRect() }))
              .filter(({ box }) => box.width > 1);
            return boxes.flatMap(({ label, box }, index) =>
              boxes
                .slice(index + 1)
                .filter(
                  ({ box: other }) =>
                    box.left < other.right - 1 &&
                    other.left < box.right - 1 &&
                    box.top < other.bottom - 1 &&
                    other.top < box.bottom - 1
                )
                .map((other) => `${label.textContent} / ${other.label.textContent}`)
            );
          }
        )
      );
      expect(touching, `${layout} labels at ${width}px`).toEqual([]);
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

test('nothing opens by itself, and what the reader opened stays open while they are on the page', async ({
  page,
}) => {
  await openQuota(page, buildFixtureDashboard());
  await dismissToasts(page);
  const toggles = page.locator('h2 button[aria-expanded]');
  await expect(toggles).toHaveCount(4);
  const expanded = page.locator('h2 button[aria-expanded="true"]');
  await expect(expanded).toHaveCount(0);
  await expect(page.locator('details[open]')).toHaveCount(0);

  await toggles.nth(0).click();
  await toggles.nth(1).click();
  await page.locator('article details > summary').first().click();
  await page.locator('footer details > summary').click();
  const kept = async () => {
    await expect(expanded).toHaveCount(2);
    await expect(page.locator('article details[open]')).toHaveCount(1);
    await expect(page.locator('footer details[open]')).toHaveCount(1);
  };
  await kept();

  // Each of these reads new data or draws the pools again.
  await layoutButton(page, '5-hour').click();
  await kept();
  await layoutButton(page, 'Weekly').click();
  await page.getByRole('checkbox', { name: 'Show emails' }).check();
  await kept();
  await layoutButton(page, 'Next day').click();
  await kept();
  await layoutButton(page, 'Side by side').click();
  await expect(page.locator('article details[open]')).toHaveCount(1);
  await layoutButton(page, 'Overview').click();
  await kept();
  const providers = page.getByRole('group', { name: 'Providers' }).getByRole('button');
  await providers.last().click();
  await expect(page.locator('article')).toHaveCount(1);
  await expect(expanded).toHaveCount(0);
  await providers.first().click();
  await kept();
});

test("an opened account's limits line up: names, bars and resets each on one row", async ({
  page,
}) => {
  const dashboard = buildFixtureDashboard();
  const claude = dashboard.pools.find((pool) => pool.provider === 'claude')!;
  const resetAtMs = dashboard.nowMs + 5 * 86_400_000;
  const limit = (id: string, remainingPercent: number, label?: string) => ({
    id,
    labelKey: `claude_quota.${id.replaceAll('-', '_')}`,
    label,
    remainingPercent,
    resetAtMs,
  });
  // One account has no 5-hour limit, the other does; both also have a limit for one model.
  claude.accounts = [0, 1].map((index) => ({
    ...claude.accounts[0],
    id: `claude-${index + 1}`,
    noFiveHourLimit: index === 0,
    windows: [
      limit('seven-day-model', 77, '7-day Fable 5'),
      ...(index === 0 ? [] : [limit('five-hour', 92)]),
      limit('seven-day', 62),
    ],
  }));
  await openQuota(page, dashboard);
  await dismissToasts(page);
  for (const [name, layout] of LAYOUTS) {
    await layoutButton(page, name).click();
    const rows = page.locator(`article[data-layout="${layout}"]`, { hasText: 'Claude' });
    for (const index of [0, 1]) await rows.locator('details > summary').nth(index).click();
    for (const width of [390, 700, 1100, 1440, 2240]) {
      await page.setViewportSize({ width, height: 1000 });
      const accounts = await rows.locator('ul[aria-label="Limits"]').evaluateAll((lists) =>
        lists.map((list) =>
          [...list.children].map((block) => ({
            id: block.getAttribute('data-limit-id'),
            top: Math.round(block.getBoundingClientRect().top),
            parts: ['span', 'span[class*="bar"], i[class*="noBar"]', ':scope > small'].map(
              (part) => {
                const box = block.querySelector(part)?.getBoundingClientRect();
                return box ? Math.round(part.includes('Bar') ? box.bottom : box.top) : null;
              }
            ),
          }))
        )
      );
      expect(accounts).toHaveLength(2);
      for (const blocks of accounts) {
        const ids = blocks.map((block) => (block.id === 'weekly' ? 'seven-day' : block.id));
        expect(ids).toEqual(['seven-day', 'five-hour', 'seven-day-model']);
        for (const top of new Set(blocks.map((block) => block.top))) {
          const line = blocks.filter((block) => block.top === top);
          for (const part of [0, 1, 2]) {
            const tops = line.map((block) => block.parts[part]).filter((value) => value !== null);
            const spread = tops.length ? Math.max(...tops) - Math.min(...tops) : 0;
            expect(spread, `${layout} at ${width}px, part ${part}`).toBeLessThanOrEqual(2);
          }
        }
      }
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    for (const index of [0, 1]) await rows.locator('details > summary').nth(index).click();
  }
});

test('Timeline explains its lines, and an empty account has only the dry stretch', async ({
  page,
}) => {
  const dashboard = buildFixtureDashboard();
  const claude = dashboard.pools.find((pool) => pool.provider === 'claude')!;
  const [account] = claude.accounts;
  claude.accounts = [
    { ...account, id: 'claude-1', remainingPercent: 0, emptyAtMs: dashboard.nowMs },
    { ...account, id: 'claude-2', remainingPercent: 60, emptyAtMs: null },
  ];
  await openQuota(page, dashboard);
  await dismissToasts(page);
  await layoutButton(page, 'Timeline').click();
  const rows = page
    .locator('article[data-layout="timeline"]', { hasText: 'Claude' })
    .locator('details > summary');
  await expect(rows).toHaveCount(2);
  const empty = rows.filter({ hasText: 'Empty now' });
  await expect(empty.locator('[class*="slopeDry"]')).toHaveCount(1);
  await expect(empty.locator('[class*="slopeLine"]')).toHaveCount(0);
  await expect(
    rows.filter({ hasNotText: 'Empty now' }).locator('[class*="slopeLine"]')
  ).toHaveCount(1);
  const key = page.getByText("Each account's line shows how much it has left");
  await expect(key).toBeVisible();
  // Rate views draw no lines, so they need no key.
  await layoutButton(page, 'Burn rate').click();
  await expect(key).toHaveCount(0);
});

test('on a phone only a sideways drag along a chart reads it, clear of the charts, and letting go ends it', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openQuota(page, buildFixtureDashboard());
  await dismissToasts(page);
  await layoutButton(page, 'Timeline').click();
  const readout = page.locator('[class*="readout"]');
  const touch = await page.context().newCDPSession(page);
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', x = 0, y = 0) =>
    touch.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: type === 'touchEnd' ? [] : [{ x, y }],
    });
  const middle = async (locator: ReturnType<Page['locator']>) => {
    await locator.scrollIntoViewIfNeeded();
    const box = (await locator.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };

  // Opening an account only opens it, wherever in the row the tap lands.
  const row = await middle(page.locator('article summary').first());
  await send('touchStart', row.x, row.y);
  await expect(readout).toHaveCount(0);
  await send('touchEnd');
  await expect(readout).toHaveCount(0);
  await expect(page.locator('article details[open]')).toHaveCount(1);
  await page.locator('article summary').first().click();
  await page.mouse.move(2, 2);

  const lane = await middle(
    page.locator('article[data-layout="timeline"] svg[role="img"]').first()
  );
  await send('touchStart', lane.x, lane.y);
  await expect(readout).toHaveCount(0);
  await send('touchMove', lane.x + 20, lane.y);
  await send('touchMove', lane.x + 60, lane.y);
  await expect(readout).toContainText('All pools');
  await expect(readout).toContainText('Gemini');
  await expect(readout).toBeInViewport({ ratio: 1 });
  const shown = (await readout.boundingBox())!;
  expect(shown.height).toBeLessThan(90);
  expect(shown.y).toBeGreaterThan(740);
  if (process.env.READOUT_SHOT) await page.screenshot({ path: process.env.READOUT_SHOT });
  await send('touchEnd');
  await expect(readout).toHaveCount(0);

  // A swipe that starts on a chart scrolls the page.
  await send('touchStart', lane.x, lane.y);
  for (const by of [15, 40, 80, 120]) {
    await send('touchMove', lane.x + 1, lane.y - by);
    await expect(readout).toHaveCount(0);
  }
  await send('touchEnd');
  await expect(readout).toHaveCount(0);
});
