import { test, expect } from './analyticsHarness';

for (const width of [1440, 920, 390])
  test(`the graph splits by provider and remembers it at ${width}px`, async ({ page, app }) => {
    await page.setViewportSize({ width, height: 900 });
    app.scenario = 'large';
    await app.login();
    await app.loaded();
    const provider = page.getByRole('button', { name: 'By provider', exact: true });
    const colours = () =>
      page
        .locator('[class*=trendLine]')
        .evaluateAll((all) => [...new Set(all.map((line) => getComputedStyle(line).stroke))]);
    const before = await colours();
    const asked = app.queries.length;
    await provider.click();
    await expect(provider).toHaveAttribute('aria-pressed', 'true');
    await expect(provider).toBeFocused();
    // Only the drawing changes: the answer already holds the split.
    expect(app.queries).toHaveLength(asked);
    const after = await colours();
    expect(after.some((colour) => before.includes(colour))).toBe(false);
    await expect(page.locator('[class*=trendSvg]')).toHaveCount(3);

    // Reading a time never moves the lanes.
    const plot = page.locator('[class*=trendPlot]').first();
    const height = (await plot.boundingBox())!.height;
    await page.locator('[class*=trendHits] rect').nth(9).hover();
    await expect(page.locator('[class*=laneHead]').first()).toContainText(/claude/i);
    expect((await plot.boundingBox())!.height).toBe(height);
    const heads = await page.locator('[class*=laneHead]').evaluateAll((all) =>
      all.map((head) => {
        const { top, bottom } = head.getBoundingClientRect();
        return { top, bottom };
      })
    );
    for (const [index, head] of heads.slice(1).entries())
      expect(head.top, 'lane names never overlap').toBeGreaterThanOrEqual(heads[index].bottom);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth
      )
    ).toBeLessThanOrEqual(0);
    if (process.env.SHOTS)
      for (const tab of ['Overview', 'Tokens & Cache', 'Cost']) {
        await app.tab(tab);
        await page.locator('[class*=trendHits] rect').nth(9).hover();
        await page
          .locator('[class*=trendCharts]')
          .screenshot({ path: `${process.env.SHOTS}/lines-${tab.split(' ')[0]}-${width}.png` });
      }

    await app.tab('Performance');
    await expect(provider).toHaveCount(0);
    await page.reload();
    if (await page.locator('input[type=password]').isVisible()) await app.login();
    await app.loaded();
    await app.tab('Overview');
    await expect(provider).toHaveAttribute('aria-pressed', 'true');
  });
