import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '../src/i18n';
import type {
  AccountQuotaWindow,
  AccountResets,
  CombinedPoolTrace,
  PoolAccount,
  PoolDashboard,
  PoolPoint,
  PoolTrace,
  QuotaPool,
} from '../src/domain/quotaPool/types';
import { quotaBrief } from '../src/features/quotaPool/model/quotaBrief';
import { outlook } from '../src/features/quotaPool/model/outlook';
import { filledSpans, placeLabels, trackRange } from '../src/features/quotaPool/model/outlookTrack';
import { traceAt } from '../src/features/quotaPool/model/timeline';
import { QUOTA_LAYOUTS, type QuotaLayout } from '../src/features/quotaPool/model/viewState';
import { formatPoolDuration } from '../src/features/quotaPool/presentation';
import { isSpent } from '../src/features/quotaPool/resetAccounts';
import { QuotaViews } from '../src/features/quotaPool/QuotaViews';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 21, 12);

const point = (atMs: number, remainingPoints: number | null, burn = 10): PoolPoint => ({
  atMs,
  remainingPoints,
  burnPointsPerHour: burn,
  drainPointsPerHour: burn,
});
const limit = (id: string, remainingPercent: number | null, resetAtMs: number | null = null) =>
  ({ id, labelKey: `claude_quota.${id}`, remainingPercent, resetAtMs }) as AccountQuotaWindow;
const account = (id: string, over: Partial<PoolAccount> = {}): PoolAccount => ({
  id,
  label: id,
  disabled: false,
  status: 'ok',
  observedAtMs: NOW,
  remainingPercent: 50,
  resetAtMs: NOW + 3 * DAY,
  burnPointsPerHour: 10,
  emptyAtMs: null,
  plan: { label: 'Max', capacityPoints: 200, known: true },
  windows: [],
  resets: null,
  ...over,
});
const pool = (provider: string, over: Partial<QuotaPool> = {}): QuotaPool => ({
  provider,
  instanceId: `${provider}-hub`,
  accountCount: 1,
  eligibleCount: 1,
  loadedCount: 1,
  capacityPoints: 200,
  remainingPoints: 100,
  burnPointsPerHour: 10,
  drainPointsPerHour: 10,
  forecastState: 'ready',
  firstEmptyAtMs: null,
  poolEmptyAtMs: null,
  nextResetAtMs: null,
  nextResetGainPoints: null,
  recorded: [point(NOW - DAY, 150), point(NOW, 100)],
  projected: [point(NOW, 100), point(NOW + DAY, 60)],
  resets: [],
  accounts: [account(`${provider}-1`)],
  ...over,
});
const held = (over: Partial<AccountResets>): AccountResets => ({
  available: 1,
  usable: 1,
  blocker: null,
  nextExpiryAtMs: null,
  observedAtMs: NOW,
  ...over,
});
const dashboard = (pools: QuotaPool[], over: Partial<PoolDashboard> = {}): PoolDashboard => ({
  nowMs: NOW,
  fromMs: NOW - 3 * DAY,
  toMs: NOW + 10 * DAY,
  window: 'weekly',
  lookbackHours: 3,
  multiplier: 1,
  historyStartedAtMs: NOW - 30 * DAY,
  lastRefreshAtMs: NOW,
  nextRefreshAtMs: NOW + HOUR,
  refreshing: false,
  issues: [],
  pools,
  ...over,
});
const render = (
  layout: QuotaLayout,
  pools: QuotaPool[],
  over: Partial<PoolDashboard> = {},
  mode: 'remaining' | 'drain' | 'burn' = 'remaining'
) =>
  renderToStaticMarkup(
    createElement(QuotaViews, {
      layout,
      pools,
      dashboard: dashboard(pools, over),
      provider: 'all',
      mode,
      reveal: false,
      savedData: false,
      onRefresh: () => {},
      onRefreshAll: () => {},
      onReorder: () => {},
    })
  );
const text = (markup: string) =>
  markup
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/[\s\u00a0]+/g, ' ');

describe('the page headline', () => {
  const empties = NOW + DAY;
  const claude = pool('claude', {
    poolEmptyAtMs: empties,
    resets: [
      { atMs: NOW + HOUR, gainPoints: 20 },
      { atMs: empties + 40 * HOUR, gainPoints: 200 },
    ],
  });

  test('names the pool that runs out first, and how long until a reset ends that', () => {
    const later = pool('codex', { poolEmptyAtMs: empties + HOUR });
    const { shortages } = quotaBrief([later, claude], dashboard([]));
    expect(shortages.map(({ pool: { provider } }) => provider)).toEqual(['claude', 'codex']);
    // The reset before it empties doesn't end the shortage.
    expect(shortages[0].backAtMs).toBe(empties + 40 * HOUR);
    expect(shortages[1].backAtMs).toBeNull();
  });

  test('lists what happens next in order, and nothing that has passed', () => {
    const blocked = account('blocked', {
      windows: [limit('five-hour', 0, NOW + 2 * HOUR), limit('opus', 0, NOW - HOUR)],
      resets: held({ available: 2, usable: 1, expiries: [NOW - DAY, NOW + 5 * HOUR] }),
    });
    const { events } = quotaBrief([{ ...claude, accounts: [blocked] }], dashboard([]));
    expect(events.map(({ kind, atMs }) => [kind, (atMs - NOW) / HOUR])).toEqual([
      ['resets', 1],
      ['limit-back', 2],
      ['resets-expire', 5],
      ['runs-out', 24],
      ['resets', 64],
    ]);
  });

  test('counts manual resets, leaving out one this browser has already used', () => {
    const accounts = [
      account('a', { resets: held({ available: 3, usable: 2, expiries: [NOW + DAY] }) }),
      account('b', { resets: held({ expiries: [NOW + DAY] }) }),
      account('spent', { resets: held({ available: 9, usable: 9 }) }),
      account('off', { disabled: true, resets: held({ available: 9, usable: 9 }) }),
    ];
    expect(
      quotaBrief([{ ...claude, accounts }], dashboard([]), ({ id }) => id === 'spent').resets
    ).toEqual({ usable: 3, held: 4, expiring: { atMs: NOW + DAY, count: 2 } });
  });

  test('says when nothing runs out, and does not say so without a forecast', async () => {
    await i18n.changeLanguage('en');
    expect(text(render('overview', [pool('claude')]))).toContain('No pool runs out before Jan 4.');
    const waiting = pool('claude', { forecastState: 'collecting', remainingPoints: null });
    const markup = text(render('overview', [waiting]));
    expect(markup).toContain('No forecast yet.');
    expect(markup).not.toContain('No pool runs out');
  });

  test('gives the date and the gap, and the scenario behind them', async () => {
    await i18n.changeLanguage('en');
    const markup = text(render('overview', [claude, pool('codex')]));
    expect(markup).toMatch(/Claude runs out Dec 22, \d+:00 [AP]M, then has nothing for 40h\./);
    expect(markup).toContain('40h gap');
  });

  test('the 5-hour view speaks for that quota alone, and an empty pool gets no run-out date', async () => {
    await i18n.changeLanguage('en');
    const empty = { ...claude, poolEmptyAtMs: NOW, remainingPoints: 0 };
    const markup = text(render('overview', [empty], { window: 'five-hour' }));
    expect(markup).toMatch(/Claude’s 5-hour quota is empty until Dec 21, \d+:00 PM\./);
    expect(markup).toContain('Runs out Empty now');
  });
});

describe('the summary of all usage', () => {
  const soon = NOW + 2 * DAY;
  const claude = pool('claude', {
    remainingPoints: 100,
    poolEmptyAtMs: NOW + DAY,
    nextResetAtMs: soon,
    nextResetGainPoints: 180,
    projected: [point(NOW, 100), point(NOW + DAY, 0), point(soon, 20), point(soon, 200)],
    resets: [{ atMs: soon, gainPoints: 180 }],
    accounts: [account('one', { resetFromPoints: 40 })],
  });
  const codex = pool('codex', { remainingPoints: 300, capacityPoints: 500 });
  const series = (over: Partial<CombinedPoolTrace> = {}): CombinedPoolTrace => ({
    capacityPoints: 700,
    remainingPoints: 400,
    burnPointsPerHour: 20,
    drainPointsPerHour: 20,
    forecastState: 'ready',
    recorded: [],
    projected: [point(NOW, 400), point(soon, 260), point(soon, 440), point(soon + DAY, 0)],
    resets: [{ atMs: soon, gainPoints: 180 }],
    poolEmptyAtMs: soon + DAY,
    rateEmptyAtMs: NOW + 20 * HOUR,
    ...over,
  });
  const show = (over?: Partial<CombinedPoolTrace>, pools = [claude, codex]) =>
    text(
      render('overview', pools, {
        combined: { all: { series: series(over), layers: [], unavailableReason: null } },
      })
    );

  test('a reset carries the forecast balance on both sides, or neither when it is not reached', () => {
    expect(outlook(claude, NOW)).toEqual({
      emptyAtMs: NOW + DAY,
      backAtMs: soon,
      gaps: [{ emptyAtMs: NOW + DAY, backAtMs: soon }],
      resets: [{ atMs: soon, gainPoints: 180, beforePoints: 20, afterPoints: 200 }],
    });
    const short = outlook({ ...claude, projected: [point(NOW, 100)] }, NOW);
    expect(short.resets[0]).toMatchObject({ beforePoints: null, afterPoints: null });
    expect(outlook(claude, soon).resets).toEqual([]);
  });

  test('a refill that runs out again is another run-out, each with its own gap', () => {
    const [first, second, third] = [NOW + DAY, NOW + 2 * DAY, NOW + 3 * DAY];
    const twice = pool('claude', {
      poolEmptyAtMs: first,
      projected: [
        point(NOW, 100),
        point(first, 0),
        point(second, 0),
        point(second, 200),
        point(second + 6 * HOUR, 0),
        point(third, 0),
        point(third, 200),
        point(third + HOUR, 190),
      ],
      resets: [second, third].map((atMs) => ({ atMs, gainPoints: 200 })),
    });
    expect(outlook(twice, NOW).gaps).toEqual([
      { emptyAtMs: first, backAtMs: second },
      { emptyAtMs: second + 6 * HOUR, backAtMs: third },
    ]);
    const { events, shortages } = quotaBrief([twice], dashboard([]));
    expect(events.map(({ kind }) => kind)).toEqual(['runs-out', 'resets', 'runs-out', 'resets']);
    expect(shortages).toHaveLength(1);
  });

  test('leads with every provider together, without resets and counting them', async () => {
    await i18n.changeLanguage('en');
    const markup = show();
    expect(markup).toMatch(/All usage runs out Dec 22, \d+:00 [AP]M if nothing resets\./);
    expect(markup).toMatch(/Counting resets, it lasts until Dec 24, \d+:00 [AP]M\./);
    // The total's own track: both run-outs, and what its reset does to the balance.
    expect(markup).toMatch(
      /Runs out if nothing resets Dec 22, \d+:00 [AP]M Resets Dec 23, \d+:00 [AP]M 260 → 440 Runs out Dec 24/
    );
  });

  test('then gives each provider its own run-out, gap and resets', async () => {
    await i18n.changeLanguage('en');
    const markup = render('overview', [claude, codex]);
    const [, first, second] = markup
      .slice(0, markup.indexOf('<article'))
      .split('<h3')
      .map((part) => text(`<h3${part}`));
    expect(first).toMatch(
      /Claude 50\.0% 100 of 200 points · 10\/h Runs out Dec 22, \d+:00 [AP]M in 24h, then empty for 24h/
    );
    // Its track names the same events in order, for a phone's list and a screen reader.
    expect(first).toMatch(
      /Runs out Dec 22, \d+:00 [AP]M 24h gap Resets Dec 23, \d+:00 [AP]M 20 → 200/
    );
    expect(second).toContain('Codex 60.0% 300 of 500 points · 10/h Lasts past Jan 4');
  });

  test('a track is filled while there is quota, on one scale of a week or a day', () => {
    const view = dashboard([]);
    const range = trackRange(view)!;
    expect(range).toEqual({ fromMs: NOW, toMs: NOW + 7 * DAY });
    expect(trackRange({ ...view, window: 'five-hour' })?.toMs).toBe(NOW + DAY);
    // Dates that don't start from now have no week ahead to draw.
    expect(trackRange({ ...view, fromMs: NOW + DAY })).toBeNull();
    expect(trackRange({ ...view, toMs: NOW + HOUR })).toBeNull();

    const spans = (...gaps: { emptyAtMs: number; backAtMs: number | null }[]) =>
      filledSpans(gaps, range).map((span) => span.map((atMs) => (atMs - NOW) / DAY));
    expect(spans()).toEqual([[0, 7]]);
    expect(spans({ emptyAtMs: NOW + DAY, backAtMs: NOW + 2 * DAY })).toEqual([
      [0, 1],
      [2, 7],
    ]);
    expect(spans({ emptyAtMs: NOW, backAtMs: NOW + 3 * DAY })).toEqual([[3, 7]]);
    expect(spans({ emptyAtMs: NOW + DAY, backAtMs: null })).toEqual([[0, 1]]);
    expect(spans({ emptyAtMs: NOW + 9 * DAY, backAtMs: null })).toEqual([[0, 7]]);
  });

  test('track labels never touch: all the dates that fit come before any longer wording', () => {
    const widths = [200, 100];
    // Alone, the longest; crowded, both dates; the second then grows into the free room.
    expect(placeLabels([{ px: 0, widths }], 500)).toEqual([{ size: 0, end: false }]);
    expect(
      placeLabels(
        [
          { px: 0, widths },
          { px: 120, widths },
        ],
        500
      )
    ).toEqual([
      { size: 1, end: false },
      { size: 0, end: false },
    ]);
    // Past the edge it ends at its moment, and a minor one never takes a main one's place.
    expect(
      placeLabels(
        [
          { px: 440, widths, minor: true },
          { px: 450, widths },
        ],
        500
      )
    ).toEqual([null, { size: 0, end: true }]);
  });

  test('says when resets carry it past the range, when none comes in time, and when idle', async () => {
    await i18n.changeLanguage('en');
    expect(show({ poolEmptyAtMs: null })).toContain('Counting resets, it lasts past Dec 31.');
    expect(show({ poolEmptyAtMs: NOW + 20 * HOUR })).toContain('No reset comes before then.');
    expect(show({ rateEmptyAtMs: null })).toContain('All usage is not being used');
    expect(show({ rateEmptyAtMs: NOW + 900 * DAY })).toContain('All usage lasts past Jan 4');
    expect(show({ poolEmptyAtMs: NOW, remainingPoints: 0 })).toMatch(/All usage is empty/);
  });

  test('one provider is its own total, so it is not listed again', async () => {
    await i18n.changeLanguage('en');
    const markup = show({}, [claude]);
    expect(markup).toContain('Claude runs out Dec 22');
    expect(render('overview', [claude])).not.toContain('By provider');
  });

  test('an account shows what its reset takes it from and to', async () => {
    await i18n.changeLanguage('en');
    expect(show()).toContain('Points at reset 40 → 200 ');
  });
});

describe('the three layouts', () => {
  const claude = pool('claude', {
    accounts: [
      account('one', { emptyAtMs: NOW + DAY, windows: [limit('five-hour', 0, NOW + 2 * HOUR)] }),
      account('two', { remainingPercent: 12, resets: held({ available: 2, usable: 1 }) }),
    ],
  });
  const pools = [claude, pool('codex')];

  test('each shows every pool and account, its balance and its lowest other limit', async () => {
    await i18n.changeLanguage('en');
    for (const layout of QUOTA_LAYOUTS) {
      const markup = render(layout, pools);
      expect(markup.match(/<article/g)).toHaveLength(2);
      expect(markup.match(/<details/g)).toHaveLength(3);
      const words = text(markup);
      for (const name of ['one', 'two', 'codex-1', '12.0%', '1 usable'])
        expect(words).toContain(name);
      // Used up, beside a weekly quota that still has 50%.
      expect(words).toMatch(/5-hour(: used up| Low 0\.0%)/);
    }
  });

  test('each marks a low balance with a word as well as colour', async () => {
    await i18n.changeLanguage('en');
    for (const layout of QUOTA_LAYOUTS)
      expect(render(layout, pools)).toMatch(/data-low="true"><svg.*?Low <\/span>12\.0%/);
  });

  test('the ends of the order have no move beyond them, and one pool has none', async () => {
    await i18n.changeLanguage('en');
    for (const layout of QUOTA_LAYOUTS) {
      const directions = [...render(layout, pools).matchAll(/data-direction="(\w+)"/g)];
      expect(directions.map((match) => match[1])).toEqual(['down', 'up']);
      expect(render(layout, [claude])).not.toContain('data-direction');
    }
  });

  test('Timeline draws one dated axis, and one keyboard control reads every lane at a moment', async () => {
    await i18n.changeLanguage('en');
    const series: PoolTrace = { ...pool('claude'), capacityPoints: 400, remainingPoints: 200 };
    const combined = { all: { series, layers: [], unavailableReason: null } };
    const markup = render('timeline', pools, { combined } as Partial<PoolDashboard>);
    expect(markup.match(/role="img"/g)).toHaveLength(3);
    expect(markup.match(/>Dec 21<\/text>/g)).toHaveLength(1);
    expect(markup.match(/type="range"/g)).toHaveLength(1);
    expect(markup).toMatch(/aria-valuetext="Dec 21, [^"]*, All pools 100, Claude 100, Codex 100"/);
  });

  test('Overview leaves every chart closed until the reader opens one', async () => {
    await i18n.changeLanguage('en');
    const short = { ...pool('codex'), poolEmptyAtMs: NOW + DAY };
    for (const pools of [[claude, short], [short]]) {
      const markup = render('overview', pools);
      expect(markup).toMatch(/aria-expanded="false" aria-controls="pool-codex-hub-codex-chart"/);
      expect(markup).not.toMatch(/aria-expanded="true"|role="img"/);
    }
  });

  test('a server that reports no manual resets field leaves the page standing', () => {
    const older: Partial<PoolAccount> = account('older');
    delete older.resets;
    expect(isSpent(older as PoolAccount)).toBe(false);
    for (const layout of QUOTA_LAYOUTS)
      expect(render(layout, [{ ...claude, accounts: [older as PoolAccount] }])).toContain('older');
  });
});

describe('reading a trace at a moment', () => {
  const trace = {
    ...pool('claude'),
    recorded: [point(NOW - 2 * HOUR, 100), point(NOW - HOUR, null), point(NOW, 80)],
    projected: [
      point(NOW, 80),
      point(NOW + HOUR, 40),
      point(NOW + HOUR, 200),
      point(NOW + 2 * HOUR, 160),
    ],
  };
  test('an unknown reading stays unknown instead of borrowing a neighbour', () => {
    expect(traceAt(trace, NOW - HOUR, NOW, 'remaining')).toBeNull();
    expect(traceAt(trace, NOW - 3 * HOUR, NOW, 'remaining')).toBeNull();
  });
  test('the forecast is read between its points, and a reset takes effect at its moment', () => {
    expect(traceAt(trace, NOW + HOUR / 2, NOW, 'remaining')).toBeCloseTo(60);
    expect(traceAt(trace, NOW + 1.5 * HOUR, NOW, 'remaining')).toBeCloseTo(180);
  });
  test('rates have no forecast to read', () => {
    expect(traceAt(trace, NOW + HOUR, NOW, 'burn')).toBeNull();
  });
});

test('durations read in the largest units that matter', () => {
  const read = (ms: number) => formatPoolDuration(ms, 'en').replace(/\u00a0/g, ' ');
  expect(read(0)).toBe('1m');
  expect(read(20 * 60_000)).toBe('20m');
  expect(read(40 * HOUR)).toBe('40h');
  expect(read(58 * HOUR)).toBe('2d 10h');
  expect(read(72 * HOUR)).toBe('3d');
});

test('the utility pill is outlined, and stays on screen on phones', () => {
  const css = readFileSync('src/styles/layout.scss', 'utf8');
  const shell = css.slice(css.indexOf('// ProxUI shell'));
  expect(shell).toMatch(
    /\.header-actions \{[^}]*border-color: color-mix\(in srgb, var\(--text-primary\)/
  );
  expect(shell).toMatch(/\.header-actions \{\s*position: fixed;/);
});
