import { AnalyticsHarness, test, expect } from './analyticsHarness';

const DAY = 86_400_000;

test('a custom start and end date drives the data, the address and a reload', async ({
  page,
  app,
}) => {
  await app.login();
  await app.loaded();
  const trigger = page.getByRole('button', { name: /^Custom/ });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Custom date range' });
  await expect(dialog.getByLabel('Start date')).toBeFocused();
  // Reversed dates explain themselves and cannot be applied.
  await dialog.getByLabel('Start date').fill('2026-10-20');
  await dialog.getByLabel('End date').fill('2026-10-05');
  await expect(dialog.getByRole('status')).toContainText('on or before');
  await expect(dialog.getByRole('button', { name: 'Apply' })).toBeDisabled();
  await dialog.getByLabel('Start date').fill('2026-01-01');
  await expect(dialog.getByRole('status')).toContainText('at most 92 days');
  await dialog.getByLabel('Start date').fill('2026-10-01');
  await expect(dialog.getByRole('status')).toContainText('5 days');
  await app.change(() => dialog.getByLabel('End date').press('Enter'));
  expect(app.queries.at(-1)).toMatchObject({
    from_ms: Date.UTC(2026, 9, 1),
    to_ms: Date.UTC(2026, 9, 6),
    granularity: 'day',
  });
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL(/range=custom&.*from=2026-10-01&to=2026-10-05/);
  await expect(page.locator('header p').first()).toContainText('5 days');

  // A preset drops the dates from the address; Custom reopens on them.
  await app.change(() => page.getByRole('button', { name: 'Today', exact: true }).click());
  await expect(page).not.toHaveURL(/from=/);
  await trigger.click();
  await expect(dialog.getByLabel('Start date')).toHaveValue('2026-10-01');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  // A link opens its own days, and hours are not offered past 31 days.
  await app.change(() =>
    page.goto('/#/analytics?tab=tokens&range=custom&bucket=hour&from=2026-08-01&to=2026-10-15')
  );
  expect(app.queries.at(-1)).toMatchObject({ granularity: 'day' });
  expect(app.queries.at(-1)!.to_ms - app.queries.at(-1)!.from_ms).toBe(76 * DAY);
  await expect(page.getByRole('button', { name: 'Hourly', exact: true })).toBeDisabled();
  // The dates in the pill never push the toolbar past the window.
  for (const width of [1440, 1024, 768, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const sideways = () =>
      page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth
      );
    await expect.poll(sideways, `no sideways scroll at ${width}px`).toBeLessThanOrEqual(0);
    // Phones fold the filters away.
    if (!(await trigger.isVisible())) continue;
    const box = (await trigger.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(width);
  }
});

for (const width of [1440, 920, 390])
  test(`the date panel stays on screen and lanes line up at ${width}px`, async ({ page, app }) => {
    await page.setViewportSize({ width, height: 900 });
    app.scenario = 'large';
    await app.login();
    await app.loaded();
    await app.tab('Tokens & Cache');
    if (width < 700)
      await page.getByRole('button', { name: 'Shared filters', exact: true }).click();
    await page.getByRole('button', { name: /^Custom/ }).click();
    const box = (await page.getByRole('dialog').boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    if (process.env.SHOTS)
      await page.screenshot({ path: `${process.env.SHOTS}/open-${width}.png` });
    // Nothing between the panel and the page clips it, on either side.
    const toolbar = (await page.locator('[class*=toolbar]').boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(toolbar.x);
    expect(box.x + box.width).toBeLessThanOrEqual(toolbar.x + toolbar.width);
    // Tabbing past Apply closes the panel and moves on.
    await page.getByRole('dialog').getByRole('button', { name: 'Apply' }).focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('dialog')).toBeHidden();
    const plots = page.locator('[class*=trendSvg]');
    await expect(plots).toHaveCount(3);
    const boxes = await plots.evaluateAll((all) =>
      all.map((plot) => {
        const { x, width: w, height } = plot.getBoundingClientRect();
        return { x: Math.round(x), w: Math.round(w), height };
      })
    );
    expect(new Set(boxes.map((b) => `${b.x}:${b.w}`)).size).toBe(1);
    for (const { height } of boxes) expect(height).toBeGreaterThan(60);
    const colours = await page
      .locator('[class*=trendLine]')
      .evaluateAll((all) => all.map((line) => getComputedStyle(line).stroke));
    expect(new Set(colours).size).toBe(3);
    if (process.env.SHOTS) {
      for (const tab of ['Tokens & Cache', 'Overview', 'Performance', 'Cost']) {
        await app.tab(tab);
        if (width > 700) await page.locator('[class*=trendHits] rect').nth(9).hover();
        await page.locator('main').evaluate((main) => main.scrollTo(0, 0));
        await page.screenshot({
          path: `${process.env.SHOTS}/${tab.split(' ')[0]}-${width}.png`,
          fullPage: true,
        });
      }
    }
  });

test('after a zone switch the header names the days the data covers', async ({ browser }) => {
  const context = await browser.newContext({ timezoneId: 'Asia/Tokyo', locale: 'en-US' });
  const page = await context.newPage();
  const app = new AnalyticsHarness(page);
  await app.install();
  // 16:00 UTC on 28 October is already the 29th in Tokyo.
  await page.clock.setFixedTime(new Date('2026-10-28T16:00:00Z'));
  await app.login();
  await app.loaded();
  await app.change(() =>
    page.goto('/#/analytics?tab=overview&range=custom&bucket=auto&from=2026-10-29&to=2026-10-29')
  );
  await expect(page.locator('header p').first()).toContainText('Oct 29, 2026');
  await app.change(() => page.getByRole('button', { name: 'Use UTC' }).click());
  expect(app.queries.at(-1)!.from_ms).toBe(Date.UTC(2026, 9, 28));
  await expect(page.locator('header p').first()).toContainText('Oct 28, 2026');
  await context.close();
});

test('days opened from a link are remembered after going back to a preset', async ({
  page,
  app,
}) => {
  await app.login();
  await app.loaded();
  await app.change(() =>
    page.goto('/#/analytics?tab=overview&range=custom&bucket=auto&from=2026-10-01&to=2026-10-05')
  );
  await app.change(() => page.goBack());
  await page.getByRole('button', { name: /^Custom/ }).click();
  await expect(page.getByLabel('Start date')).toHaveValue('2026-10-01');
});

test('the header names the days a snapshot from before midnight covers', async ({ page, app }) => {
  await app.login();
  await app.loaded();
  app.servedTo = Date.UTC(2026, 9, 28, 23, 59, 50);
  await app.change(() =>
    page.goto('/#/analytics?tab=overview&range=custom&bucket=auto&from=2026-10-27&to=2026-10-29')
  );
  await expect(page.locator('header p').first()).toContainText('2 days');
  await expect(page.getByRole('button', { name: /^Custom/ })).toContainText('29, 2026');
});
