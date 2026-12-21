import { describe, expect, test } from 'bun:test';
import { buildDashboard, measuredRates, projectPool } from '../server/quota/domain';
import type { DashboardOptions } from '../server/quota/domain';
import type { QuotaSample, StoredAccount } from '../server/quota/types';
import {
  EXHAUSTED_POLL_INTERVAL_MS,
  EXHAUSTED_STALE_MS,
  HOUR_MS,
  STALE_MS,
} from '../server/quota/types';
import { buildAccounts } from '../server/quota/accounts';

const now = Date.UTC(2026, 9, 27, 12);
const account = (id = 'a', patch: Partial<StoredAccount> = {}): StoredAccount => ({
  id,
  provider: 'claude',
  name: 'private-file.json',
  email: 'private@example.test',
  disabled: false,
  retired: false,
  lastSeenAtMs: now,
  lastErrorAtMs: null,
  ...patch,
});
const sample = (at: number, remaining: number, patch: Partial<QuotaSample> = {}): QuotaSample => ({
  accountId: 'a',
  window: 'weekly',
  observedAtMs: at,
  remainingPercent: remaining,
  resetAtMs: now + HOUR_MS,
  periodHours: 168,
  ...patch,
});
const options: DashboardOptions = {
  nowMs: now,
  window: 'weekly',
  lookbackHours: 3,
  multiplier: 1,
  offsetDays: 0,
  reveal: false,
};
const collection = {
  historyStartedAtMs: now,
  lastRefreshAtMs: now,
  nextRefreshAtMs: now + 300_000,
  refreshing: false,
  issues: [],
};
const dashboard = (
  accounts: StoredAccount[],
  samples: QuotaSample[],
  patch: Partial<DashboardOptions> = {}
) => buildDashboard(accounts, samples, { ...options, ...patch }, collection);

describe('measured quota rates', () => {
  test('requires actual observation span, not a fresh balance', () => {
    expect(measuredRates([sample(now, 60)], now, 3).burn).toBeNull();
    expect(measuredRates([sample(now - 60_000, 61), sample(now, 60)], now, 3).burn).toBeNull();
    expect(measuredRates([sample(now - 600_000, 70), sample(now, 60)], now, 3).burn).toBe(60);
  });
  test('resets replenish drain but never produce negative burn', () => {
    const points = [sample(now - 600_000, 10, { resetAtMs: now - 300_000 }), sample(now, 95)];
    expect(measuredRates(points, now, 3)).toEqual({ burn: null, drain: -510 });
  });
  test('a balance that jitters within its cycle is not usage', () => {
    // Gemini, 21 Dec 2026: the reported balance bounced between two values while nothing ran, and
    // every dip counted as burn (32 points/h served against a real decline of 12).
    const week = { resetAtMs: now + 120 * HOUR_MS, periodHours: 168 };
    const series = (values: number[]) =>
      values.map((value, i) => sample(now - (values.length - 1 - i) * 600_000, value, week));
    const idle = series([92.1, 91.15, 92.1, 91.15, 92.1, 91.15, 92.1]);
    expect(measuredRates(idle, now, 1).burn).toBeCloseTo(0, 6);
    // Jitter on top of a real decline leaves the decline: 1.2 points in an hour.
    const used = measuredRates(series([92.1, 91.15, 92.0, 91.1, 91.7, 90.8, 90.9]), now, 1);
    expect(used.burn).toBeCloseTo(1.2, 6);
    expect(used.burn).toBeCloseTo(used.drain!, 6);
    // Ending above where it began is no usage either, never a negative burn.
    expect(measuredRates(series([91.1, 91.2, 91.1, 91.9]), now, 1).burn).toBe(0);
  });
  test('a refill within the cycle still never offsets what was used', () => {
    const week = { resetAtMs: now + 120 * HOUR_MS, periodHours: 168 };
    // 4 points used, a reset claimed (+14), then 2 more used, over 30 minutes.
    const claimed = [
      sample(now - 1_800_000, 90, week),
      sample(now - 1_200_000, 86, week),
      sample(now - 600_000, 100, week),
      sample(now, 98, week),
    ];
    expect(measuredRates(claimed, now, 1).burn).toBeCloseTo(6 / (20 / 60), 6);
  });
  test('outages, future samples and stale samples do not become known rates', () => {
    // A gap the balance rose across (a reset was used in it) is unknown; one that only dropped is
    // measured (see 'a gap in readings within one reset cycle').
    expect(
      measuredRates([sample(now - STALE_MS - 1, 50), sample(now, 80)], now, 3).burn
    ).toBeNull();
    expect(measuredRates([sample(now - 600_000, 80), sample(now + 1, 50)], now, 3).burn).toBeNull();
    expect(
      measuredRates([sample(now - 1_800_000, 80), sample(now - 1_200_000, 50)], now, 3).burn
    ).toBeNull();
  });
});

describe('pooled forecast scenarios', () => {
  test('fractional depletion instants finish without timestamp-rounding loops', () => {
    const samples = [sample(now - 600_000, 67), sample(now, 14)];
    const pool = dashboard([account()], samples).pools[0];
    expect(pool.forecastState).toBe('ready');
    expect(pool.firstEmptyAtMs).toBeCloseTo(now + (14 / 318) * HOUR_MS, 0);
    expect(pool.projected.some((point) => point.remainingPoints === 0)).toBe(true);
    const tiny = projectPool(
      [{ remaining: 2e-8, rate: 600, resetAtMs: now + HOUR_MS, periodHours: 5, capacity: 100 }],
      now,
      now + HOUR_MS
    );
    expect(tiny.poolEmptyAtMs).toBe(now);
    expect(tiny.points.at(-1)?.remainingPoints).toBe(100);
  });
  test('records reset jumps at the same instant and caps each account at 100', () => {
    const result = projectPool(
      [{ remaining: 50, rate: 10, resetAtMs: now + HOUR_MS, periodHours: 5, capacity: 100 }],
      now,
      now + 2 * HOUR_MS
    );
    expect(result.resets).toEqual([{ atMs: now + HOUR_MS, gainPoints: 60 }]);
    expect(
      result.points.filter((p) => p.atMs === now + HOUR_MS).map((p) => p.remainingPoints)
    ).toEqual([40, 100]);
    expect(result.points.at(-1)?.remainingPoints).toBe(90);
    expect(result.poolEmptyAtMs).toBeNull();
  });
  test('distinguishes first account empty from the entire pool empty', () => {
    const result = projectPool(
      [
        { remaining: 10, rate: 10, resetAtMs: now + 5 * HOUR_MS, periodHours: 168, capacity: 100 },
        { remaining: 40, rate: 20, resetAtMs: now + 5 * HOUR_MS, periodHours: 168, capacity: 100 },
      ],
      now,
      now + 3 * HOUR_MS
    );
    // Fill-first: the pool's 30/h drains A (10) in 20 minutes, then B (40) by 100 minutes.
    expect(result.firstEmptyAtMs).toBe(now + HOUR_MS / 3);
    expect(result.poolEmptyAtMs).toBe(now + (5 * HOUR_MS) / 3);
    expect(result.points.every((p) => (p.remainingPoints ?? 0) >= 0)).toBe(true);
  });
  test('fill-first: pool demand moves to whichever account has quota, soonest reset first', () => {
    // Two drained accounts and one serving all traffic, as on the live Claude pool.
    const result = projectPool(
      [
        { remaining: 0, rate: 0, resetAtMs: now + 19 * HOUR_MS, periodHours: 168, capacity: 2000 },
        { remaining: 0, rate: 0, resetAtMs: now + 84 * HOUR_MS, periodHours: 168, capacity: 2000 },
        {
          remaining: 420,
          rate: 54,
          resetAtMs: now + 138 * HOUR_MS,
          periodHours: 168,
          capacity: 2000,
        },
      ],
      now,
      now + 150 * HOUR_MS
    );
    const at = (hours: number) =>
      result.points.filter((p) => p.atMs <= now + hours * HOUR_MS).at(-1)?.remainingPoints;
    expect(result.poolEmptyAtMs).toBeCloseTo(now + (420 / 54) * HOUR_MS, -3);
    // The first account's reset is consumed at the pool's burn rate, not left idle.
    expect(at(29)).toBeCloseTo(2000 - 54 * 10, 6);
    expect(at(84 - 0.01)).toBe(0);
    expect(at(94)).toBeCloseTo(2000 - 54 * 10, 6);
    expect(result.resets.map((r) => r.gainPoints)).toEqual([2000, 2000, 2000]);
  });
  test('idle retains remaining balance until the observed reset', () => {
    const result = projectPool(
      [{ remaining: 30, rate: 0, resetAtMs: now + HOUR_MS, periodHours: 168, capacity: 100 }],
      now,
      now + 2 * HOUR_MS
    );
    expect(result.poolEmptyAtMs).toBeNull();
    expect(result.points.at(-1)?.remainingPoints).toBe(100);
    expect(result.resets[0].gainPoints).toBe(70);
  });
});

describe('dashboard evidence and privacy', () => {
  test('normalizes enabled accounts once and keeps providers separate', () => {
    const result = dashboard(
      [account(), account('b', { provider: 'codex' }), account('disabled', { disabled: true })],
      [
        sample(now, 50),
        sample(now, 80, { accountId: 'b' }),
        sample(now, 100, { accountId: 'disabled' }),
      ]
    );
    expect(result.pools.map((p) => [p.remainingPoints, p.capacityPoints])).toEqual([
      [50, 100],
      [80, 100],
    ]);
    expect(result.pools[0].forecastState).toBe('collecting');
    expect(JSON.stringify(result)).not.toContain('private');
    expect(
      dashboard([account()], [sample(now, 50)], { reveal: true }).pools[0].accounts[0].email
    ).toBe('private@example.test');
  });
  test('an account that never reported is unknown, not zero', () => {
    expect(dashboard([account()], []).pools[0].remainingPoints).toBeNull();
  });
  test('a stale account adds its last reading to the total, flagged as estimated', () => {
    // One quiet stream never blanks the total: its last reading stands in, and the pool says so.
    const stale = dashboard([account()], [sample(now - STALE_MS - 1, 50)]).pools[0];
    expect(stale.remainingPoints).toBe(50);
    expect(stale.estimatedCount).toBe(1);
    expect(stale.forecastState).toBe('stale');
    expect(stale.projected).toEqual([]);
  });
  test('a window that reset since the last reading counts as refilled, flagged as estimated', () => {
    const pool = dashboard([account()], [sample(now, 2, { resetAtMs: now })]).pools[0];
    expect(pool.remainingPoints).toBe(100);
    expect(pool.estimatedCount).toBe(1);
    expect(pool.nextResetAtMs).toBeNull();
  });
  test('a fresh pool reports no estimates', () => {
    expect(dashboard([account()], [sample(now, 50)]).pools[0].estimatedCount).toBe(0);
  });
  test('fresh and stale streams aggregate; rates come from the streams that have them', () => {
    const samples = [
      sample(now - 600_000, 60),
      sample(now, 50),
      sample(now - STALE_MS - 600_000, 90, { accountId: 'b' }),
      sample(now - STALE_MS - 1, 80, { accountId: 'b' }),
    ];
    const pool = dashboard([account('a'), account('b')], samples).pools[0];
    expect(pool.remainingPoints).toBe(50 + 80);
    expect(pool.estimatedCount).toBe(1);
    expect(pool.burnPointsPerHour).toBe(60);
  });
  test('missing observations immediately supersede balances and break rate intervals', () => {
    const samples = [sample(now - 600_000, 60), sample(now, 0, { remainingPercent: null })];
    const pool = dashboard([account()], samples).pools[0];
    expect(pool.remainingPoints).toBeNull();
    expect(pool.accounts[0].status).toBe('missing-window');
    expect(pool.recorded.at(-1)?.remainingPoints).toBeNull();
    expect(measuredRates(samples, now, 3)).toEqual({ burn: null, drain: null });
    expect(measuredRates([sample(now - 1_200_000, 80), ...samples], now, 3)).toEqual({
      burn: null,
      drain: null,
    });
    expect(
      dashboard([account()], [...samples, sample(now + 1, 50)], { nowMs: now + 1 }).pools[0]
        .remainingPoints
    ).toBe(50);
  });
  test('weekly and five-hour windows are never combined', () => {
    const result = dashboard(
      [account()],
      [sample(now, 50), sample(now, 80, { window: 'five-hour' })],
      { window: 'five-hour' }
    );
    expect(result.pools[0].remainingPoints).toBe(80);
  });
  test('complete observations enable forecasts, incomplete account sets suppress them', () => {
    const samples = [sample(now - 600_000, 60), sample(now, 50)];
    expect(dashboard([account()], samples).pools[0].forecastState).toBe('ready');
    expect(dashboard([account(), account('missing')], samples).pools[0].projected).toEqual([]);
  });
  test('a re-enabled account with no rate yet adds its balance and keeps the pool forecast', () => {
    // Disabled for hours, then re-enabled: one fresh reading, no rate yet. The pool is the sum of
    // its parts: b adds its balance and no demand of its own; a's measured demand drives it.
    const serving = [sample(now - 600_000, 60), sample(now, 50)];
    const reenabled = (resetAtMs: number) => [
      sample(now - 13 * HOUR_MS, 30, { accountId: 'b', resetAtMs }),
      sample(now, 30, { accountId: 'b', resetAtMs }),
    ];
    const later = dashboard(
      [account('a'), account('b')],
      [...serving, ...reenabled(now + 96 * HOUR_MS)]
    ).pools[0];
    expect(later.accounts.map((a) => [a.status, a.burnPointsPerHour])).toEqual([
      ['ok', 60],
      ['ok', null],
    ]);
    expect(later.forecastState).toBe('ready');
    expect(later.burnPointsPerHour).toBe(60);
    expect(later.recorded.at(-1)?.burnPointsPerHour).toBe(60);
    expect(later.projected[0].remainingPoints).toBe(80);
    expect(later.firstEmptyAtMs).toBe(now + (50 / 60) * HOUR_MS);
    // Even when fill-first serves b first, the forecast draws the demand a has measured.
    const sooner = dashboard(
      [account('a'), account('b')],
      [...serving, ...reenabled(now + HOUR_MS / 2)]
    ).pools[0];
    expect(sooner.forecastState).toBe('ready');
    expect(sooner.firstEmptyAtMs).toBe(now + (30 / 60) * HOUR_MS);
    // A failing account beside one with no rate yet: no measured demand, so no forecast.
    const failing = dashboard(
      [account('a', { lastErrorAtMs: now }), account('b')],
      [sample(now - 2 * HOUR_MS, 60), ...reenabled(now + 96 * HOUR_MS)]
    ).pools[0];
    expect(failing.forecastState).toBe('partial');
    expect(failing.projected).toEqual([]);
    // A stale account whose window reset since its last reading has no current rate.
    const expired = dashboard(
      [account('a'), account('b')],
      [
        ...serving,
        sample(now - 20 * 60_000, 90, { accountId: 'b', resetAtMs: now - 60_000 }),
        sample(now - 10 * 60_000, 80, { accountId: 'b', resetAtMs: now - 60_000 }),
      ]
    ).pools[0];
    expect(expired.accounts[1].status).toBe('stale');
    expect(expired.burnPointsPerHour).toBe(60);
    // No account has a measured rate yet: still collecting.
    expect(dashboard([account('b')], reenabled(now + HOUR_MS)).pools[0].forecastState).toBe(
      'collecting'
    );
  });
  test('a failed poll does not hide a sample that is still fresh', () => {
    const samples = [sample(now - 720_000, 60), sample(now - 120_000, 50)];
    const pool = dashboard([account('a', { lastErrorAtMs: now })], samples).pools[0];
    expect(pool.accounts[0].status).toBe('ok');
    expect(pool.forecastState).toBe('ready');
    expect(pool.remainingPoints).toBe(50);
  });
  test('failed polls count once the latest sample is stale or absent', () => {
    const stale = [sample(now - STALE_MS - 1, 50)];
    for (const [samples, total] of [
      [stale, 50],
      [[], null],
    ] as const) {
      const pool = dashboard([account('a', { lastErrorAtMs: now })], [...samples]).pools[0];
      expect(pool.accounts[0].status).toBe('error');
      expect(pool.remainingPoints).toBe(total);
    }
  });
  test('an account whose polls keep failing (needs re-auth) keeps the history and forecast drawn', () => {
    const lastRead = now - HOUR_MS;
    const ownReset = now + 48 * HOUR_MS;
    const healthy = [
      sample(now - 2 * HOUR_MS, 80),
      ...[4, 3, 2, 1, 0].map((step) => sample(now - step * 600_000, 50 + step * 10)),
    ];
    const failing = [
      sample(lastRead - 600_000, 40, { accountId: 'b', resetAtMs: ownReset }),
      sample(lastRead, 40, { accountId: 'b', resetAtMs: ownReset }),
    ];
    const result = dashboard(
      [account('a'), account('b', { lastErrorAtMs: now - 60_000 })],
      [...healthy, ...failing]
    );
    const pool = result.pools[0];
    expect(pool.accounts.map((a) => a.status)).toEqual(['ok', 'error']);
    // The card still says the total leans on an estimate.
    expect(pool.forecastState).toBe('partial');
    expect(pool.remainingPoints).toBe(90);
    // History after the failing account's last reading holds that reading instead of going blank.
    const afterLastRead = pool.recorded.filter((point) => point.atMs > lastRead);
    expect(afterLastRead.length).toBeGreaterThan(0);
    expect(afterLastRead.every((point) => point.remainingPoints !== null)).toBe(true);
    expect(pool.recorded.at(-1)?.remainingPoints).toBe(90);
    // The forecast still runs from the same total; the failing account takes no demand.
    expect(pool.projected[0]?.remainingPoints).toBe(90);
    expect(pool.firstEmptyAtMs).not.toBeNull();
    const beforeOwnReset = pool.projected.filter((point) => point.atMs < ownReset);
    expect(
      Math.min(...beforeOwnReset.map((point) => point.remainingPoints!))
    ).toBeGreaterThanOrEqual(40);
    expect(pool.resets.length).toBeGreaterThan(0);
    // The combined total keeps its forecast too.
    expect(result.combined?.all?.series?.projected.length).toBeGreaterThan(0);
  });
  test('a failing account with an odd or unknown reset period still forecasts, in bounded time', () => {
    const healthy = [sample(now - 600_000, 60), sample(now, 50)];
    for (const patch of [
      { resetAtMs: now - HOUR_MS, periodHours: 1e-12 },
      { resetAtMs: now - HOUR_MS, periodHours: null },
      { resetAtMs: null, periodHours: null },
    ]) {
      const failing = [sample(now - 2 * HOUR_MS, 40, { accountId: 'b', ...patch })];
      const pool = dashboard(
        [account('a'), account('b', { lastErrorAtMs: now })],
        [...healthy, ...failing]
      ).pools[0];
      expect(pool.accounts[1].status).toBe('error');
      expect(pool.projected.length).toBeGreaterThan(0);
      expect(pool.projected[0].remainingPoints).toBe(pool.remainingPoints);
    }
  });
  test("the next reset's date and gain come from the same forecast event", () => {
    const healthy = [sample(now - 600_000, 60), sample(now, 50)];
    const soon = now + HOUR_MS / 2;
    const failing = [sample(now - 2 * HOUR_MS, 40, { accountId: 'b', resetAtMs: soon })];
    const pool = dashboard(
      [account('a'), account('b', { lastErrorAtMs: now })],
      [...healthy, ...failing]
    ).pools[0];
    // The failing account resets first: its +60 gain goes with its own date.
    expect(pool.nextResetAtMs).toBe(soon);
    expect(pool.nextResetGainPoints).toBe(60);
    expect(pool.resets[0]).toEqual({ atMs: soon, gainPoints: 60 });
  });
  test('failing accounts read before the range step at each reset, up to the last point', () => {
    const before = Date.UTC(2026, 9, 23);
    const first = now - 5 * 60_000;
    const read = (accountId: string, resetAtMs: number) =>
      sample(before, 40, { accountId, resetAtMs });
    const view = dashboard(
      [account('a', { lastErrorAtMs: now }), account('b', { lastErrorAtMs: now })],
      [read('a', first), read('b', now)]
    );
    for (const recorded of [view.pools[0].recorded, view.combined!.all!.series!.recorded]) {
      const at = (atMs: number) => recorded.find((p) => p.atMs === atMs)?.remainingPoints;
      expect(at(first - 1)).toBe(80);
      expect(at(first)).toBe(140);
      expect(at(now - 1)).toBe(140);
      expect(at(now)).toBe(200);
    }
  });
  test('a failing account with no balance to stand in still withholds the forecast', () => {
    const samples = [sample(now - 600_000, 60), sample(now, 50)];
    const pool = dashboard([account('a'), account('b', { lastErrorAtMs: now })], samples).pools[0];
    expect(pool.accounts[1].status).toBe('error');
    expect(pool.projected).toEqual([]);
  });
  test('inventory failure preserves uncertainty even when previous quota samples are current', () => {
    const result = buildDashboard([account()], [sample(now, 50)], options, {
      ...collection,
      issues: [{ provider: 'claude', code: 'inventory-unavailable' }],
    });
    expect(result.pools[0].remainingPoints).toBeNull();
    expect(result.pools[0].forecastState).toBe('partial');
  });
  test('accounts carry the latest reset reading without leaking the collection map', () => {
    const resets = {
      available: 2,
      usable: 1,
      blocker: null,
      nextExpiryAtMs: now + HOUR_MS,
      observedAtMs: now,
    };
    const result = buildDashboard([account()], [sample(now, 50)], options, {
      ...collection,
      resets: new Map([[account().id, resets]]),
    });
    expect(result.pools[0].accounts[0].resets).toEqual(resets);
    expect('resets' in result).toBe(false);
    expect(dashboard([account()], []).pools[0].accounts[0].resets).toBeNull();
  });
  test('accounts carry their latest reported windows and nothing extra leaks', () => {
    const fiveHour = {
      id: 'five-hour',
      labelKey: 'claude_quota.five_hour',
      remainingPercent: 30,
      resetAtMs: now + HOUR_MS,
    };
    const result = buildDashboard([account()], [sample(now, 50)], options, {
      ...collection,
      windows: new Map([[account().id, [fiveHour]]]),
    });
    expect(result.pools[0].accounts[0].windows).toEqual([fiveHour]);
    expect('windows' in result).toBe(false);
    expect(dashboard([account()], [sample(now, 50)]).pools[0].accounts[0].windows).toEqual([]);
  });
  test('recorded histories hold the last balance flat across a stretch with no reports', () => {
    // The balance rose across the gap (a reset was used in it): when is unknown, so it is held.
    const recorded = dashboard([account()], [sample(now - HOUR_MS, 50), sample(now, 80)]).pools[0]
      .recorded;
    expect(recorded.map((p) => [p.atMs, p.remainingPoints])).toEqual([
      [now - HOUR_MS, 50],
      [now - 1, 50],
      [now, 80],
    ]);
    expect(recorded[1].burnPointsPerHour).toBeNull();
  });
  test('an explicit missing observation is not held across the gap after it', () => {
    const samples = [sample(now - HOUR_MS, 0, { remainingPercent: null }), sample(now, 50)];
    const recorded = dashboard([account()], samples).pools[0].recorded;
    expect(recorded.map((p) => p.remainingPoints)).toEqual([null, null, 50]);
  });
  describe('an account silent while others report (e.g. disabled for a while)', () => {
    // One quiet account never blanks the pool: its own readings fill its share of the total.
    const minutes = 60_000;
    const steady = Array.from({ length: 25 }, (_, i) => sample(now - 2 * HOUR_MS + i * 5 * minutes, 50));
    const at = (recorded: { atMs: number; remainingPoints: number | null }[], t: number) =>
      recorded.find((p) => p.atMs === t)?.remainingPoints;
    const run = (
      before: number,
      after: number,
      afterPatch: Partial<QuotaSample> = {},
      beforePatch: Partial<QuotaSample> = {}
    ) =>
      dashboard(
        [account('a'), account('b')],
        [
          ...steady,
          sample(now - 2 * HOUR_MS, before, { accountId: 'b', ...beforePatch }),
          sample(now, after, { accountId: 'b', ...afterPatch }),
        ]
      ).pools[0].recorded;
    test('is a straight line between its own readings when both sides share a reset cycle', () => {
      // b read 90, went silent, then read 80 in the same cycle: halfway it held 85.
      expect(at(run(90, 80), now - HOUR_MS)).toBe(50 + 85);
    });
    test('holds its last reading when its balance rose across the gap (a reset was used)', () => {
      expect(at(run(80, 95), now - HOUR_MS)).toBe(50 + 80);
    });
    test('holds its last reading while its cycle has not reset, even if the next one is in a new cycle', () => {
      expect(at(run(90, 80, { resetAtMs: now + 200 * HOUR_MS }), now - HOUR_MS)).toBe(50 + 90);
    });
    test('counts a window that reset during the silence as refilled', () => {
      // b's cycle ended at now - 90 min with no reading since: the reset restored it to 100%.
      expect(
        at(run(10, 95, { resetAtMs: now + 100 * HOUR_MS }, { resetAtMs: now - 90 * minutes }), now - HOUR_MS)
      ).toBe(50 + 100);
    });
    test('an explicit missing observation is still unknown', () => {
      expect(at(run(90, 0, {}, { remainingPercent: null }), now - HOUR_MS)).toBeNull();
    });
    test('the current total takes its last reading too, and says it is an estimate', () => {
      const data = dashboard([account('a'), account('b')], [...steady, sample(now - 2 * HOUR_MS, 90, { accountId: 'b' })]);
      expect(data.pools[0].remainingPoints).toBe(50 + 90);
      expect(data.pools[0].estimatedCount).toBe(1);
      // One quiet account never switches the forecast off: it holds its last reading.
      expect(data.pools[0].forecastState).toBe('stale');
      expect(data.pools[0].projected[0].remainingPoints).toBe(50 + 90);
    });
  });
  test('an account added later joins the history at its first sample instead of blanking it', () => {
    const minutes = 60_000;
    const accounts = [
      account('a', { firstSampleAtMs: now - 2 * HOUR_MS }),
      account('b', { firstSampleAtMs: now }),
    ];
    const samples = [
      sample(now - 10 * minutes, 80),
      sample(now - 5 * minutes, 70),
      sample(now, 60),
      sample(now, 40, { accountId: 'b' }),
    ];
    const recorded = dashboard(accounts, samples).pools[0].recorded;
    expect(recorded.map((p) => [p.atMs, p.remainingPoints])).toEqual([
      [now - 10 * minutes, 80],
      [now - 5 * minutes, 70],
      [now, 100],
    ]);
  });
  test('a provider added later stacks as zero before it joined, matching the combined total', () => {
    const minutes = 60_000;
    const accounts = [
      account('c', { provider: 'codex', firstSampleAtMs: now - 2 * HOUR_MS }),
      account('b', { firstSampleAtMs: now }),
    ];
    const samples = [
      sample(now - 5 * minutes, 70, { accountId: 'c' }),
      sample(now, 60, { accountId: 'c' }),
      sample(now, 40, { accountId: 'b' }),
    ];
    const all = dashboard(accounts, samples).combined.all;
    expect(all.series?.recorded.map((p) => p.remainingPoints)).toEqual([70, 100]);
    const layer = (provider: string) =>
      all.layers
        ?.find((entry) => entry.provider === provider)
        ?.recorded.map((p) => p.remainingPoints);
    expect(layer('claude')).toEqual([0, 40]);
    expect(layer('codex')).toEqual([70, 60]);
  });
  test('an account that reported before stays unknown while it is missing', () => {
    const minutes = 60_000;
    const accounts = [
      account('a', { firstSampleAtMs: now - 2 * HOUR_MS }),
      account('b', { firstSampleAtMs: now - 2 * HOUR_MS }),
    ];
    const samples = [
      sample(now - 5 * minutes, 70),
      sample(now, 60),
      sample(now, 40, { accountId: 'b' }),
    ];
    const recorded = dashboard(accounts, samples).pools[0].recorded;
    expect(recorded.map((p) => p.remainingPoints)).toEqual([null, 100]);
  });
  test('future scenarios scale predictions without changing recorded balances or rates', () => {
    const samples = [sample(now - 600_000, 60), sample(now, 50)];
    const normal = dashboard([account()], samples).pools[0];
    const doubled = dashboard([account()], samples, { multiplier: 2 }).pools[0];
    expect(doubled.recorded).toEqual(normal.recorded);
    expect(doubled.firstEmptyAtMs! - now).toBe((normal.firstEmptyAtMs! - now) / 2);
  });
});

describe('accounts without a five-hour limit', () => {
  const fiveHour = (accountId: string, remaining: number | null, at = now) =>
    sample(at, remaining ?? 0, {
      accountId,
      window: 'five-hour',
      remainingPercent: remaining,
      resetAtMs: remaining === null ? null : now + HOUR_MS,
      periodHours: remaining === null ? null : 5,
    });
  const ultra = account('u', { plan: 'default_claude_max_20x' });
  const pro = account('p', { plan: 'claude_pro' });
  const steady = [fiveHour('p', 60, now - 600_000), fiveHour('p', 50)];

  test('an Ultra account answering without a five-hour window is left out of that pool, not unknown', () => {
    const view = dashboard([ultra, pro], [fiveHour('u', null), ...steady], { window: 'five-hour' });
    const pool = view.pools[0];
    expect(pool.accounts.find((a) => a.id === 'u')?.status).toBe('no-limit');
    expect(pool.accountCount).toBe(2);
    expect(pool.eligibleCount).toBe(1);
    expect(pool.capacityPoints).toBe(100);
    expect(pool.forecastState).not.toBe('partial');
    expect(pool.remainingPoints).toBe(50);
    expect(view.combined?.claude.series?.remainingPoints).not.toBeNull();
  });
  test('the weekly pool still counts that account', () => {
    const weekly = (id: string) => sample(now, 80, { accountId: id });
    const pool = dashboard([ultra, pro], [weekly('u'), weekly('p')]).pools[0];
    expect(pool.accounts.find((a) => a.id === 'u')?.status).toBe('ok');
    expect(pool.eligibleCount).toBe(2);
  });
  test('only Ultra is exempt; a missing five-hour window on any other plan stays unknown', () => {
    const pool = dashboard([pro], [fiveHour('p', null)], { window: 'five-hour' }).pools[0];
    expect(pool.accounts[0].status).toBe('missing-window');
    expect(pool.forecastState).toBe('partial');
  });
  test('a pool of only such accounts says so instead of claiming no accounts', () => {
    const pool = dashboard([ultra], [fiveHour('u', null)], { window: 'five-hour' }).pools[0];
    expect(pool.forecastState).toBe('no-limit');
    expect(pool.eligibleCount).toBe(0);
  });
  test('a stale answer does not count as proof the limit is gone', () => {
    const old = now - STALE_MS - 1;
    const pool = dashboard(
      [account('u', { plan: 'default_claude_max_20x', lastSeenAtMs: old })],
      [fiveHour('u', null, old)],
      {
        window: 'five-hour',
      }
    ).pools[0];
    expect(pool.accounts[0].status).toBe('stale');
  });
  test('an account still listed whose polls fail (needs re-auth) keeps its proven no-limit', () => {
    const old = now - STALE_MS - 1;
    const view = dashboard(
      [account('u', { plan: 'default_claude_max_20x', lastErrorAtMs: now })],
      [fiveHour('u', null, old)],
      { window: 'five-hour' }
    );
    expect(view.pools[0].accounts[0].status).toBe('no-limit');
    expect(view.pools[0].forecastState).toBe('no-limit');
  });
});

describe('Codex accounts whose provider reports only a weekly window', () => {
  const codex = (id: string, patch: Partial<StoredAccount> = {}) =>
    account(id, { provider: 'codex', plan: 'pro', ...patch });
  // One successful read writes both lanes at the same instant: the weekly balance, and a null
  // five-hour sample when the payload has no five-hour window.
  const weekly = (accountId: string, at = now) => sample(at, 17, { accountId, periodHours: 168 });
  const missingFiveHour = (accountId: string, at = now) =>
    sample(at, 0, {
      accountId,
      window: 'five-hour',
      remainingPercent: null,
      resetAtMs: null,
      periodHours: null,
    });
  const fiveHour = (accountId: string, remaining: number, at = now) =>
    sample(at, remaining, { accountId, window: 'five-hour', periodHours: 5 });
  const codexPool = (view: ReturnType<typeof dashboard>) =>
    view.pools.find((pool) => pool.provider === 'codex')!;
  const view = (accounts: StoredAccount[], samples: QuotaSample[]) =>
    dashboard(accounts, samples, { window: 'five-hour' });

  test('is no-limit in the five-hour pool, outside its capacity, and does not withhold the total', () => {
    const accounts = [codex('c'), codex('d')];
    const samples = [
      weekly('c'),
      missingFiveHour('c'),
      fiveHour('d', 60, now - 600_000),
      fiveHour('d', 50),
    ];
    const result = view(accounts, samples);
    const pool = codexPool(result);
    expect(pool.accounts.find((a) => a.id === 'c')?.status).toBe('no-limit');
    expect(pool.accounts.find((a) => a.id === 'c')?.noFiveHourLimit).toBe(true);
    expect(pool.accountCount).toBe(2);
    expect(pool.eligibleCount).toBe(1);
    expect(pool.capacityPoints).toBe(2000);
    expect(pool.forecastState).not.toBe('partial');
    expect(pool.remainingPoints).toBe(1000);
    expect(result.combined?.codex.series?.remainingPoints).not.toBeNull();
  });
  test('a pool of only such accounts says so instead of withholding', () => {
    const pool = codexPool(view([codex('c')], [weekly('c'), missingFiveHour('c')]));
    expect(pool.forecastState).toBe('no-limit');
    expect(pool.eligibleCount).toBe(0);
  });
  test('the weekly pool still counts that account, and flags it', () => {
    const pool = codexPool(dashboard([codex('c')], [weekly('c'), missingFiveHour('c')]));
    expect(pool.accounts[0].status).toBe('ok');
    expect(pool.accounts[0].noFiveHourLimit).toBe(true);
    expect(pool.eligibleCount).toBe(1);
  });
  test('an account that reports a five-hour window is unchanged', () => {
    const pool = codexPool(view([codex('c')], [weekly('c'), fiveHour('c', 40)]));
    expect(pool.accounts[0].status).toBe('ok');
    expect(pool.accounts[0].noFiveHourLimit).toBeFalsy();
    expect(pool.eligibleCount).toBe(1);
    expect(pool.capacityPoints).toBe(2000);
  });
  test('a reading with no weekly window either stays missing, not no-limit', () => {
    const empty = sample(now, 0, { window: 'weekly', remainingPercent: null });
    const pool = codexPool(view([codex('c')], [empty, missingFiveHour('c')]));
    expect(pool.accounts[0].status).toBe('missing-window');
    expect(pool.accounts[0].noFiveHourLimit).toBeFalsy();
    expect(pool.forecastState).toBe('partial');
  });
  test('a failed read is still errored, and a stale answer is not proof', () => {
    const old = now - STALE_MS - 1;
    const failed = codexPool(view(
      [codex('c', { lastSeenAtMs: old, lastErrorAtMs: now })],
      [weekly('c', old), missingFiveHour('c', old)]
    ));
    expect(failed.accounts[0].status).toBe('error');
    expect(failed.forecastState).not.toBe('no-limit');
    const stale = codexPool(view(
      [codex('c', { lastSeenAtMs: old })],
      [weekly('c', old), missingFiveHour('c', old)]
    ));
    expect(stale.accounts[0].status).toBe('stale');
  });
  test('an account still listed whose polls fail keeps its proven weekly-only answer', () => {
    const old = now - STALE_MS - 1;
    const pool = codexPool(
      view([codex('c', { lastErrorAtMs: now })], [weekly('c', old), missingFiveHour('c', old)])
    );
    expect(pool.accounts[0].status).toBe('no-limit');
    expect(pool.forecastState).toBe('no-limit');
  });
  test('a later five-hour reading supersedes an earlier weekly-only one', () => {
    const pool = codexPool(view(
      [codex('c')],
      [weekly('c', now - 600_000), missingFiveHour('c', now - 600_000), weekly('c'), fiveHour('c', 40)]
    ));
    expect(pool.accounts[0].status).toBe('ok');
    expect(pool.accounts[0].noFiveHourLimit).toBeFalsy();
  });
  test('Claude Pro without a five-hour window stays unknown (the rule is unchanged)', () => {
    const pool = view(
      [account('p', { plan: 'claude_pro' })],
      [sample(now, 17, { accountId: 'p' }), missingFiveHour('p')]
    ).pools.find((entry) => entry.provider === 'claude')!;
    expect(pool.accounts[0].status).toBe('missing-window');
  });
});

describe('accounts known to have no five-hour limit', () => {
  const fiveHourWindow = {
    id: 'five-hour',
    labelKey: 'claude_quota.five_hour',
    remainingPercent: 50,
    resetAtMs: null,
  };
  const weeklyWindow = {
    id: 'seven-day',
    labelKey: 'claude_quota.seven_day',
    remainingPercent: 80,
    resetAtMs: null,
  };
  const withWindows = (
    accounts: StoredAccount[],
    windows: Record<string, (typeof weeklyWindow)[]>
  ) =>
    buildDashboard(accounts, [sample(now, 80)], options, {
      ...collection,
      windows: new Map(Object.entries(windows)),
    }).pools[0].accounts;
  const ultra = account('u', { plan: 'default_claude_max_20x' });
  const pro = account('p', { plan: 'claude_pro' });
  test('is flagged for Ultra when its latest reading has other windows but no five-hour one', () => {
    const [u] = withWindows([ultra], { u: [weeklyWindow] });
    expect(u.noFiveHourLimit).toBe(true);
  });
  test('is not flagged while the five-hour window is still reported, or before any reading', () => {
    expect(
      withWindows([ultra], { u: [weeklyWindow, fiveHourWindow] })[0].noFiveHourLimit
    ).toBeFalsy();
    expect(withWindows([ultra], {})[0].noFiveHourLimit).toBeFalsy();
  });
  test('is never inferred for other plans', () => {
    expect(withWindows([pro], { p: [weeklyWindow] })[0].noFiveHourLimit).toBeFalsy();
  });
});

describe('account identifiers', () => {
  test('a masked identifier is always sent; the full email only when revealed', () => {
    const hidden = dashboard(
      [account('a', { email: 'ada.lovelace@example.test' })],
      [sample(now, 80)]
    );
    const view = hidden.pools[0].accounts[0];
    expect(view.identifier).toBe('ada•••ce@ex•••.test');
    expect(view.email).toBeUndefined();
    expect(JSON.stringify(hidden)).not.toContain('ada.lovelace');
    const shown = dashboard(
      [account('a', { email: 'ada.lovelace@example.test' })],
      [sample(now, 80)],
      {
        reveal: true,
      }
    );
    expect(shown.pools[0].accounts[0].email).toBe('ada.lovelace@example.test');
  });
  test('names that are not emails are masked too', () => {
    const view = dashboard(
      [account('a', { email: null, name: 'secret-credential-file.json' })],
      [sample(now, 80)]
    );
    const identifier = view.pools[0].accounts[0].identifier;
    expect(identifier).toBe('sec•••on');
    expect(JSON.stringify(view)).not.toContain('credential-file');
  });
});

describe('accounts read every 30 minutes because they are fully used', () => {
  const checked = now - EXHAUSTED_POLL_INTERVAL_MS;
  const quiet = new Set(['a']);
  const outOfWeekly = (at: number, accountId = 'a') => [
    sample(at, 0, { accountId, resetAtMs: now + 48 * HOUR_MS }),
    sample(at, 40, { accountId, window: 'five-hour', periodHours: 5, resetAtMs: now + HOUR_MS }),
  ];
  const view = (
    accounts: StoredAccount[],
    samples: QuotaSample[],
    exhausted: ReadonlySet<string>,
    patch: Partial<DashboardOptions> = {}
  ) => buildDashboard(accounts, samples, { ...options, ...patch }, { ...collection, exhausted });
  const listed = (samples: QuotaSample[], exhausted: ReadonlySet<string>, patch = {}) =>
    buildAccounts({
      accounts: [account('a', patch)],
      latestSamples: samples,
      windows: new Map(),
      resets: new Map(),
      billing: new Map(),
      balances: new Map(),
      exhausted,
      nowMs: now,
      reveal: false,
      collection: { lastRefreshAtMs: now, nextRefreshAtMs: now, refreshing: false },
    }).accounts[0].status;
  test('stay current between checks in both windows and in the account list', () => {
    for (const window of ['weekly', 'five-hour'] as const) {
      const pool = view([account()], outOfWeekly(checked), quiet, { window }).pools[0];
      expect(pool.accounts[0].status).toBe('ok');
    }
    expect(view([account()], outOfWeekly(checked), quiet).pools[0].accounts[0].remainingPercent).toBe(0);
    expect(listed(outOfWeekly(checked), quiet)).toBe('ok');
  });
  test('one failed check is not yet an error; a second one is', () => {
    const failed = { lastErrorAtMs: now - 60_000 };
    const once = now - 2 * EXHAUSTED_POLL_INTERVAL_MS + 60_000;
    expect(listed(outOfWeekly(once), quiet, failed)).toBe('ok');
    const pool = view([account('a', failed)], outOfWeekly(once), quiet);
    expect(pool.pools[0].accounts[0].status).toBe('ok');
    const twice = now - 2 * EXHAUSTED_POLL_INTERVAL_MS - STALE_MS - 1;
    expect(listed(outOfWeekly(twice), quiet, failed)).toBe('error');
  });
  test('only accounts the collector holds quiet get the longer limit', () => {
    expect(view([account()], outOfWeekly(checked), new Set()).pools[0].accounts[0].status).toBe(
      'stale'
    );
    expect(listed(outOfWeekly(checked), new Set())).toBe('stale');
    const late = now - EXHAUSTED_STALE_MS - 1;
    expect(view([account()], outOfWeekly(late), quiet).pools[0].accounts[0].status).toBe('stale');
    expect(listed(outOfWeekly(late), quiet)).toBe('stale');
  });
  test("keep the pool chart's burn, drain and newest balance known", () => {
    // b is read every 5 minutes and burns 1%/5 min; a is read every 30 minutes at 0%.
    const samples: QuotaSample[] = [];
    for (let at = now - 3 * HOUR_MS; at <= now - 20 * 60_000; at += EXHAUSTED_POLL_INTERVAL_MS)
      samples.push(...outOfWeekly(at).filter((entry) => entry.window === 'weekly'));
    for (let at = now - 3 * HOUR_MS, left = 90; at <= now; at += 300_000, left -= 1)
      samples.push(sample(at, left, { accountId: 'b' }));
    const pool = view([account('a'), account('b')], samples, quiet).pools[0];
    const recent = pool.recorded.filter((point) => point.atMs >= now - HOUR_MS);
    expect(recent.length).toBeGreaterThan(0);
    expect(recent.every((point) => point.burnPointsPerHour !== null)).toBe(true);
    expect(recent.every((point) => point.drainPointsPerHour !== null)).toBe(true);
    expect(recent.every((point) => point.remainingPoints !== null)).toBe(true);
    expect(pool.burnPointsPerHour).not.toBeNull();
    // A past quiet stretch keeps its measured zero burn once the account is back to normal reads.
    const past = view([account('a'), account('b')], samples, new Set()).pools[0];
    const earlier = past.recorded.filter(
      (point) => point.atMs >= now - 2 * HOUR_MS && point.atMs <= now - HOUR_MS
    );
    expect(earlier.every((point) => point.burnPointsPerHour !== null)).toBe(true);
  });
  test('going quiet does not rewrite older history', () => {
    // A day-old 40-minute outage while the balance fell: never a measured interval or held line.
    const samples: QuotaSample[] = [];
    const day = now - 24 * HOUR_MS;
    for (let at = day - HOUR_MS, left = 70; at <= day; at += 300_000, left -= 1)
      samples.push(sample(at, left, { resetAtMs: now + 48 * HOUR_MS }));
    samples.push(sample(day + 40 * 60_000, 50, { resetAtMs: now + 48 * HOUR_MS }));
    samples.push(...outOfWeekly(checked));
    // b, read every 5 minutes throughout, gives the chart points inside a's outage.
    for (let at = day - HOUR_MS, left = 90; at <= day + HOUR_MS; at += 300_000, left -= 0.5)
      samples.push(sample(at, left, { accountId: 'b', resetAtMs: now + 48 * HOUR_MS }));
    const accounts = [account('a'), account('b')];
    const before = view(accounts, samples, new Set()).pools[0].recorded;
    const after = view(accounts, samples, quiet).pools[0].recorded;
    const old = (points: typeof before) => points.filter((point) => point.atMs < now - HOUR_MS);
    expect(old(before).some((point) => point.atMs > day && point.atMs < day + 40 * 60_000)).toBe(
      true
    );
    expect(old(after)).toEqual(old(before));
  });
  test('the end of a quiet stretch keeps its burn known after the window resets', () => {
    const samples: QuotaSample[] = [];
    const resetAt = now - 10 * 60_000;
    for (let at = now - 3 * HOUR_MS; at <= now - HOUR_MS; at += EXHAUSTED_POLL_INTERVAL_MS)
      samples.push(sample(at, 0, { resetAtMs: resetAt }));
    samples.push(sample(now - 5 * 60_000, 100, { resetAtMs: now + 7 * 24 * HOUR_MS }));
    for (let at = now - 3 * HOUR_MS, left = 90; at <= now; at += 300_000, left -= 1)
      samples.push(sample(at, left, { accountId: 'b' }));
    const pool = view([account('a'), account('b')], samples, new Set()).pools[0];
    const ended = pool.recorded.filter((point) => point.atMs >= now - HOUR_MS && point.atMs < resetAt);
    expect(ended.length).toBeGreaterThan(0);
    expect(ended.every((point) => point.burnPointsPerHour !== null)).toBe(true);
  });
  test('a pool of only quiet accounts keeps a continuous burn line', () => {
    const samples: QuotaSample[] = [];
    for (let at = now - 3 * HOUR_MS; at <= now - 20 * 60_000; at += EXHAUSTED_POLL_INTERVAL_MS)
      samples.push(sample(at, 0, { resetAtMs: now + 48 * HOUR_MS }));
    const pool = view([account()], samples, quiet).pools[0];
    expect(pool.recorded.length).toBeGreaterThan(2);
    expect(pool.recorded.slice(1).every((point) => point.burnPointsPerHour === 0)).toBe(true);
  });
  test('neither a disabled account that left nor quiet accounts read apart break that line', () => {
    const samples: QuotaSample[] = [sample(now - 48 * HOUR_MS, 30, { accountId: 'c' })];
    // a and b are both fully used and read 20 and 10 minutes apart in turn.
    for (let at = now - 155 * 60_000; at <= now - 35 * 60_000; at += EXHAUSTED_POLL_INTERVAL_MS) {
      samples.push(sample(at, 0, { accountId: 'a', resetAtMs: now + 48 * HOUR_MS }));
      samples.push(sample(at + 20 * 60_000, 0, { accountId: 'b', resetAtMs: now + 48 * HOUR_MS }));
    }
    const accounts = [account('a'), account('b'), account('c', { disabled: true })];
    const pool = view(accounts, samples, new Set(['a', 'b'])).pools[0];
    // Once each has two readings, every reading is a point with a measured burn: no held points.
    const recent = pool.recorded.filter((point) => point.atMs >= now - 105 * 60_000);
    expect(recent).toHaveLength(7);
    expect(recent.every((point) => point.burnPointsPerHour === 0)).toBe(true);
  });
  test('an account at 0% the collector does not hold quiet stops adding burn after 15 minutes', () => {
    const samples: QuotaSample[] = [];
    for (let at = now - 140 * 60_000 - 20 * 60_000, left = 60; left >= 0; at += 600_000, left -= 5)
      samples.push(sample(at, left, { resetAtMs: now + 48 * HOUR_MS }));
    const last = samples[samples.length - 1].observedAtMs;
    expect(now - last).toBeGreaterThan(STALE_MS);
    for (let at = now - 2 * HOUR_MS; at <= now; at += 300_000)
      samples.push(sample(at, 50, { accountId: 'b', resetAtMs: now + 48 * HOUR_MS }));
    const pool = view([account('a'), account('b')], samples, new Set()).pools[0];
    expect(pool.accounts.find((entry) => entry.id === 'a')!.status).toBe('stale');
    expect(pool.burnPointsPerHour).toBe(0);
  });
  test('a 30-minute gap is measured when its balance held or dropped, not when it rose', () => {
    const points = [sample(now - 1_800_000, 10), sample(now, 5)];
    expect(measuredRates(points, now, 3).burn).toBe(10);
    const rose = [sample(now - 1_800_000, 5), sample(now, 10)];
    expect(measuredRates(rose, now, 3).burn).toBeNull();
    const same = [sample(now - 1_800_000, 0), sample(now, 0)];
    expect(measuredRates(same, now, 3).burn).toBe(0);
  });
});

describe('a gap in readings within one reset cycle (9 Dec: agy stopped for 4h43m)', () => {
  const minutes = 60_000;
  const weekly = { resetAtMs: now + 80 * HOUR_MS, periodHours: 168 };
  // Read every 10 minutes, dropping 0.2 points each, then nothing until one reading 4.6 lower.
  const before = Array.from({ length: 8 }, (_, i) =>
    sample(now - 6 * HOUR_MS + i * 10 * minutes, 38.7 - i * 0.2, weekly)
  );
  const lastBefore = before[before.length - 1];
  const after = sample(now, lastBefore.remainingPercent! - 4.6, weekly);
  const gapMs = now - lastBefore.observedAtMs;

  test('what was used across the gap is measured, averaged over it', () => {
    const rates = measuredRates([lastBefore, after], now, 6);
    expect(rates.burn).toBeCloseTo((4.6 * HOUR_MS) / gapMs, 6);
    expect(rates.drain).toBeCloseTo((4.6 * HOUR_MS) / gapMs, 6);
  });
  test('an interval that began before the lookback counts only its share inside it', () => {
    // Even use across the gap: the last hour of it holds that hour's share at the same rate.
    expect(measuredRates([lastBefore, after], now, 1).burn).toBeCloseTo(
      (4.6 * HOUR_MS) / gapMs,
      6
    );
  });
  test('a gap across a reset, or one the balance rose across, is still not measured', () => {
    const reset = [
      sample(now - 4 * HOUR_MS, 10, { resetAtMs: now - HOUR_MS }),
      sample(now, 95, { resetAtMs: now + 167 * HOUR_MS }),
    ];
    expect(measuredRates(reset, now, 6).burn).toBeNull();
    const rose = [sample(now - 4 * HOUR_MS, 30, weekly), sample(now, 40, weekly)];
    expect(measuredRates(rose, now, 6).burn).toBeNull();
  });
  test('the forecast is back with the first reading after the gap', () => {
    const pool = dashboard([account()], [...before, after], { lookbackHours: 1 }).pools[0];
    expect(pool.forecastState).toBe('ready');
    expect(pool.burnPointsPerHour).toBeCloseTo((4.6 * HOUR_MS) / gapMs, 6);
  });
  test('the segment across the gap is marked as estimated, and only that one', () => {
    const recorded = dashboard([account()], [...before, after], { lookbackHours: 1 }).pools[0]
      .recorded;
    expect(recorded.filter((point) => point.estimated).map((point) => point.atMs)).toEqual([now]);
    // Held across a rise (a reset was used): drawn flat then stepped, not estimated.
    const rose = dashboard([account()], [sample(now - HOUR_MS, 50), sample(now, 80)]).pools[0];
    expect(rose.recorded.some((point) => point.estimated)).toBe(false);
    // Another account read during the gap: the stretch has readings, so nothing is estimated.
    const minutes = 60_000;
    const other = Array.from({ length: 13 }, (_, i) =>
      sample(now - HOUR_MS + i * 5 * minutes, 50, { accountId: 'b', ...weekly })
    );
    const pair = dashboard(
      [account('a'), account('b')],
      [sample(now - HOUR_MS, 40, weekly), sample(now, 36, weekly), ...other]
    ).pools[0];
    expect(pair.recorded.some((point) => point.estimated)).toBe(false);
  });
  test('the history is the straight line across the gap, not held flat then dropped', () => {
    const recorded = dashboard([account()], [...before, after], { lookbackHours: 1 }).pools[0]
      .recorded;
    expect(recorded.some((point) => point.atMs === now - 1)).toBe(false);
    expect(recorded.at(-1)).toMatchObject({ atMs: now });
    expect(recorded.at(-1)!.remainingPoints).toBeCloseTo(after.remainingPercent!, 6);
    expect(recorded.at(-1)!.burnPointsPerHour).toBeCloseTo((4.6 * HOUR_MS) / gapMs, 6);
  });
});
