import { describe, expect, test } from 'bun:test';
import { buildDashboard, type DashboardOptions } from '../server/quota/domain';
import { combineProjections, combinedPools } from '../server/quota/combined';
import type { PoolPoint } from '../src/domain/quotaPool/types';
import type { QuotaSample, StoredAccount } from '../server/quota/types';
import { HOUR_MS, STALE_MS } from '../server/quota/types';

const now = Date.UTC(2026, 9, 28, 12);
const accounts: StoredAccount[] = ['claude', 'codex'].map((provider, index) => ({
  id: `a${index}`,
  instanceId: provider,
  provider: provider as 'claude' | 'codex',
  name: 'private.json',
  email: 'private@example.test',
  disabled: false,
  retired: false,
  lastSeenAtMs: now,
  lastErrorAtMs: null,
}));
const options: DashboardOptions = {
  nowMs: now,
  window: 'weekly',
  lookbackHours: 3,
  multiplier: 1,
  offsetDays: 0,
  reveal: false,
};
const collection = {
  historyStartedAtMs: now - HOUR_MS,
  lastRefreshAtMs: now,
  nextRefreshAtMs: now + 300000,
  refreshing: false,
  issues: [],
};
const samples: QuotaSample[] = accounts.flatMap((account, index) =>
  [0, 1, 2].map((i) => ({
    accountId: account.id,
    window: 'weekly' as const,
    observedAtMs: now - (2 - i) * 300000 - index * 1000,
    remainingPercent: 80 - i * (index + 1),
    resetAtMs: now + (index + 1) * HOUR_MS,
    periodHours: 168,
  }))
);
const point = (atMs: number, remainingPoints: number | null): PoolPoint => ({
  atMs,
  remainingPoints,
  burnPointsPerHour: null,
  drainPointsPerHour: null,
});

describe('combined provider totals', () => {
  test('adds current balances and records at shared observation times using account rules', () => {
    const data = buildDashboard(accounts, samples, options, collection);
    const total = data.combined!.all.series!;
    expect(total.capacityPoints).toBe(200);
    expect(total.remainingPoints).toBe(154);
    expect(total.recorded.at(-1)?.remainingPoints).toBe(154);
    expect(total.recorded[0].remainingPoints).toBeNull(); // Codex arrived first: Claude is not zero.
    expect(total.burnPointsPerHour).toBeCloseTo(
      data.pools.reduce((sum, p) => sum + p.burnPointsPerHour!, 0),
      8
    );
    expect(total.projected[0].remainingPoints).toBe(154);
    expect(JSON.stringify(total)).not.toContain('private');
    expect(data.combined!.claude.series?.remainingPoints).toBe(78);
    expect(data.combined!.codex.series?.remainingPoints).toBe(76);
  });
  test('returns aligned per-provider contributions with the same totals and no account metadata', () => {
    const combined = buildDashboard(accounts, samples, options, collection).combined!.all;
    expect(combined.layers?.map((layer) => layer.provider)).toEqual(['claude', 'codex']);
    for (const kind of ['recorded', 'projected'] as const) {
      const total = combined.series![kind];
      for (const layer of combined.layers!) {
        expect(layer[kind].map((point) => point.atMs)).toEqual(total.map((point) => point.atMs));
        expect('accounts' in layer).toBe(false);
      }
      total.forEach((point, index) => {
        if (point.remainingPoints !== null)
          expect(
            combined.layers!.reduce((sum, layer) => sum + layer[kind][index].remainingPoints!, 0)
          ).toBeCloseTo(point.remainingPoints, 8);
      });
    }
    expect(JSON.stringify(combined.layers)).not.toContain('private');
    const projected = combined.series!.projected;
    const resetIndex = projected.findIndex(
      (point, index) => index > 0 && point.atMs === projected[index - 1].atMs
    );
    expect(resetIndex).toBeGreaterThan(0);
    const codex = combined.layers!.find((layer) => layer.provider === 'codex')!;
    // Claude's first reset must not introduce a jump in Codex's layer.
    expect(codex.projected[resetIndex].remainingPoints).toBe(
      codex.projected[resetIndex - 1].remainingPoints
    );
  });

  test('preserves independent consumption and simultaneous or staggered reset jumps', () => {
    const a = [point(0, 10), point(10, 0), point(10, 100), point(20, 90)];
    const b = [point(0, 30), point(5, 25), point(5, 75), point(20, 60)];
    expect(combineProjections([a, b]).map((p) => [p.atMs, p.remainingPoints])).toEqual([
      [0, 40],
      [5, 30],
      [5, 80],
      [10, 70],
      [10, 170],
      [20, 150],
    ]);
    expect(
      combineProjections([a, a])
        .filter((p) => p.atMs === 10)
        .map((p) => p.remainingPoints)
    ).toEqual([0, 200]);
  });
  test('never fills missing projection endpoints, gaps or absent traces', () => {
    expect(
      combineProjections([
        [point(0, 10), point(10, null), point(20, 5)],
        [point(5, 20), point(15, 10)],
      ]).map((p) => p.remainingPoints)
    ).toEqual([null, null, null, null, null]);
    expect(combineProjections([[], [point(0, 10)]])).toEqual([]);
  });
  test('no reports hold the total and every provider layer flat instead of breaking', () => {
    const gap = (before: number, after: number) =>
      accounts.flatMap((account, index) =>
        [now - 2 * HOUR_MS, now].map((observedAtMs, i) => ({
          accountId: account.id,
          window: 'weekly' as const,
          observedAtMs,
          remainingPercent: i ? after : before,
          resetAtMs: now + (index + 1) * HOUR_MS,
          periodHours: 168,
        }))
      );
    // The balances rose across the gap (resets were used in it): when is unknown, so held.
    const rose = buildDashboard(accounts, gap(50, 80), options, collection).combined!.all;
    expect(rose.series!.recorded.map((p) => [p.atMs, p.remainingPoints])).toEqual([
      [now - 2 * HOUR_MS, 100],
      [now - 1, 100],
      [now, 160],
    ]);
    for (const layer of rose.layers!) {
      expect(layer.recorded.map((p) => p.remainingPoints)).toEqual([50, 50, 80]);
    }
    // Only dropped within one cycle: the straight line between the readings, no held step.
    const used = buildDashboard(accounts, gap(80, 50), options, collection).combined!.all;
    expect(used.series!.recorded.map((p) => [p.atMs, p.remainingPoints])).toEqual([
      [now - 2 * HOUR_MS, 160],
      [now, 100],
    ]);
    // The total and every provider layer mark that segment as estimated, so it draws dotted.
    for (const recorded of [used.series!.recorded, ...used.layers!.map((l) => l.recorded)]) {
      expect(recorded.map((p) => p.estimated ?? false)).toEqual([false, true]);
    }
  });
  test('a provider silent while another reports draws its own lane dotted, not the total', () => {
    // a0 (claude) reads every 5 minutes; a1 (codex) reads, then nothing for 2 hours, then lower.
    const weekly = (
      accountId: string,
      observedAtMs: number,
      remainingPercent: number,
      index: number
    ) => ({
      accountId,
      window: 'weekly' as const,
      observedAtMs,
      remainingPercent,
      resetAtMs: now + (index + 1) * HOUR_MS,
      periodHours: 168,
    });
    const steady = Array.from({ length: 25 }, (_, i) =>
      weekly('a0', now - 2 * HOUR_MS + i * 300_000, 60, 0)
    );
    const silent = [weekly('a1', now - 2 * HOUR_MS, 80, 1), weekly('a1', now, 50, 1)];
    const all = buildDashboard(accounts, [...steady, ...silent], options, collection).combined!.all;
    const estimatedAt = (recorded: PoolPoint[]) =>
      recorded.filter((p) => p.estimated).map((p) => p.atMs);
    // The total has a0's readings throughout: measured, so solid.
    expect(estimatedAt(all.series!.recorded)).toEqual([]);
    const lane = (provider: string) => all.layers!.find((l) => l.provider === provider)!.recorded;
    expect(estimatedAt(lane('claude'))).toEqual([]);
    // The codex lane has no reading of its own between them: every point inside the gap is dotted.
    expect(estimatedAt(lane('codex'))).toEqual(steady.slice(1).map((s) => s.observedAtMs));
  });
  test('unknown current windows suppress the total and forecast, keeping known history', () => {
    const broken = samples.map((s) =>
      s.accountId === 'a1' && s.observedAtMs === now - 1000 ? { ...s, remainingPercent: null } : s
    );
    const data = buildDashboard(accounts, broken, options, collection);
    expect(data.combined!.all.series!.remainingPoints).toBeNull();
    expect(data.combined!.all.series!.recorded.at(-1)?.remainingPoints).toBeNull();
    expect(data.combined!.all.series!.projected).toEqual([]);
  });
  test('stale and expired observations contribute an estimate, never blank the total', () => {
    for (const [patch, codex] of [
      [{ observedAtMs: now - STALE_MS - 1 }, 76],
      [{ resetAtMs: now - 1 }, 100],
    ] as const) {
      const old = samples
        .filter((s) => s.accountId === 'a0')
        .concat({ ...samples.at(-1)!, ...patch });
      const data = buildDashboard(accounts, old, options, collection);
      const claude = data.pools.find((pool) => pool.provider === 'claude')!.remainingPoints!;
      expect(data.combined!.all.series!.remainingPoints).toBe(claude + codex);
      expect(data.combined!.all.series!.forecastState).not.toBe('ready');
    }
  });
  test('does not inflate capacity from duplicate same-provider sources or empty failures', () => {
    const data = buildDashboard(accounts, samples, options, collection);
    const a = data.pools.find((p) => p.provider === 'claude')!;
    let read = false;
    expect(
      combinedPools([a, { ...a, instanceId: 'second' }], () => {
        read = true;
        return [];
      })
    ).toEqual({ series: null, unavailableReason: 'ambiguous-sources' });
    expect(read).toBe(false);
    const failed = {
      ...a,
      provider: 'codex' as const,
      accounts: [],
      eligibleCount: 0,
      accountCount: 0,
      forecastState: 'partial' as const,
      remainingPoints: null,
    };
    const total = combinedPools([a, failed], () => a.recorded).series!;
    expect(total.remainingPoints).toBeNull();
    expect(total.recorded).toEqual([]);
    expect(total.projected).toEqual([]);
  });
  test('excludes disabled, retired and unresolved accounts from displayed totals', () => {
    const extra = { ...accounts[0], id: 'extra', instanceId: undefined };
    const data = buildDashboard([...accounts, extra], samples, options, {
      ...collection,
      sources: [
        { instanceId: 'claude', sourceLabel: 'Claude' },
        { instanceId: 'codex', sourceLabel: 'Codex' },
      ],
    });
    expect(data.combined!.all.series!.capacityPoints).toBe(200);
    for (const patch of [{ disabled: true }, { retired: true }]) {
      const result = buildDashboard(
        [{ ...accounts[0], ...patch }, accounts[1]],
        samples,
        options,
        collection
      );
      expect(result.combined!.all.series!.remainingPoints).toBe(76);
      expect(result.combined!.all.series!.capacityPoints).toBe(100);
    }
    expect(buildDashboard([], [], options, collection).combined!.all.unavailableReason).toBe(
      'no-accounts'
    );
  });
  test('a provider with no 5-hour limit adds nothing and never empties the 5-hour total', () => {
    // Codex answered with a weekly window and an explicit missing 5-hour one (same reading), so it
    // has no 5-hour limit. The combined 5-hour total and its history are Claude's alone.
    const fiveHour: QuotaSample[] = [0, 1, 2].flatMap((i) => {
      const at = now - (2 - i) * 300000;
      return [
        {
          accountId: 'a0',
          window: 'five-hour' as const,
          observedAtMs: at,
          remainingPercent: 90 - i,
          resetAtMs: now + HOUR_MS,
          periodHours: 5,
        },
        {
          accountId: 'a0',
          window: 'weekly' as const,
          observedAtMs: at,
          remainingPercent: 80,
          resetAtMs: now + 100 * HOUR_MS,
          periodHours: 168,
        },
        {
          accountId: 'a1',
          window: 'weekly' as const,
          observedAtMs: at + 1000,
          remainingPercent: 50,
          resetAtMs: now + 100 * HOUR_MS,
          periodHours: 168,
        },
        {
          accountId: 'a1',
          window: 'five-hour' as const,
          observedAtMs: at + 1000,
          remainingPercent: null,
          resetAtMs: null,
          periodHours: null,
        },
      ];
    });
    const data = buildDashboard(
      accounts,
      fiveHour,
      { ...options, window: 'five-hour' },
      collection
    );
    const claude = data.combined!.claude.series!;
    const total = data.combined!.all.series!;
    expect(data.pools.find((pool) => pool.provider === 'codex')!.forecastState).toBe('no-limit');
    expect(total.capacityPoints).toBe(claude.capacityPoints);
    expect(total.remainingPoints).toBe(claude.remainingPoints);
    expect(total.forecastState).toBe(claude.forecastState);
    expect(total.recorded.length).toBeGreaterThan(0);
    expect(total.recorded).toEqual(claude.recorded);
  });

  // The Gemini source was retired with its only account disabled; its stored readings stay.
  const retiredGemini: StoredAccount = {
    ...accounts[0],
    id: 'g',
    instanceId: 'gemini',
    provider: 'antigravity',
    disabled: true,
  };
  const geminiReading = (window: 'weekly' | 'five-hour', at: number): QuotaSample => ({
    accountId: 'g',
    window,
    observedAtMs: at,
    remainingPercent: 90,
    resetAtMs: now + 2 * HOUR_MS,
    periodHours: window === 'weekly' ? 168 : 5,
  });

  test('a dormant pool keeps its history in the 5-hour total when the live pools have no limit', () => {
    // Claude Ultra and Codex both answer without a 5-hour window.
    const claudeUltra = { ...accounts[0], plan: 'default_claude_max_20x' };
    const at = now - 300000;
    const fiveHour: QuotaSample[] = [
      {
        accountId: 'a0',
        window: 'five-hour',
        observedAtMs: at,
        remainingPercent: null,
        resetAtMs: null,
        periodHours: null,
      },
      {
        accountId: 'a0',
        window: 'weekly',
        observedAtMs: at,
        remainingPercent: 80,
        resetAtMs: now + 100 * HOUR_MS,
        periodHours: 168,
      },
      {
        accountId: 'a1',
        window: 'weekly',
        observedAtMs: at,
        remainingPercent: 50,
        resetAtMs: now + 100 * HOUR_MS,
        periodHours: 168,
      },
      {
        accountId: 'a1',
        window: 'five-hour',
        observedAtMs: at,
        remainingPercent: null,
        resetAtMs: null,
        periodHours: null,
      },
      geminiReading('five-hour', at),
    ];
    const total = buildDashboard(
      [claudeUltra, accounts[1], retiredGemini],
      fiveHour,
      { ...options, window: 'five-hour' },
      collection
    ).combined!.all.series!;
    // Gemini Ultra Lite is unknown here (no plan): one unit, 90 points.
    expect(total.recorded.find((point) => point.atMs === at)?.remainingPoints).toBe(90);
  });

  test("a dormant pool's layer stacks under the live forecast with nothing ahead of it", () => {
    const data = buildDashboard(
      [...accounts, retiredGemini],
      [...samples, geminiReading('weekly', now - 600000)],
      options,
      collection
    );
    const all = data.combined!.all;
    expect(all.series!.forecastState).toBe('ready');
    expect(all.series!.projected.length).toBeGreaterThan(0);
    const gemini = all.layers!.find((layer) => layer.provider === 'antigravity')!;
    for (const layer of all.layers!) {
      expect(layer.projected.map((p) => p.atMs)).toEqual(all.series!.projected.map((p) => p.atMs));
    }
    expect(gemini.projected.every((p) => p.remainingPoints === 0)).toBe(true);
    expect(gemini.historyOnly).toBe(true);
    expect(all.layers!.filter((layer) => layer.historyOnly)).toHaveLength(1);
  });

  test('the total and each account say where the current rate takes them, under the scenario', () => {
    for (const multiplier of [0, 0.5, 2] as const) {
      const data = buildDashboard(accounts, samples, { ...options, multiplier }, collection);
      const total = data.combined!.all.series!;
      const rate = total.burnPointsPerHour! * multiplier;
      if (rate === 0) expect(total.rateEmptyAtMs).toBeNull();
      else expect(total.rateEmptyAtMs).toBeCloseTo(now + (154 / rate) * HOUR_MS, 0);
      // Claude resets in an hour, Codex in two.
      data.pools.forEach((pool, index) => {
        const [account] = pool.accounts;
        expect(account.resetFromPoints).toBeCloseTo(
          Math.max(
            0,
            account.remainingPercent! - account.burnPointsPerHour! * multiplier * (index + 1)
          ),
          6
        );
      });
    }
  });

  test('plan weights, scenarios and both windows use the same authoritative total', () => {
    for (const window of ['weekly', 'five-hour'] as const)
      for (const multiplier of [0, 0.5, 1, 2] as const) {
        const data = buildDashboard(
          accounts.map((a) => ({
            ...a,
            plan: a.provider === 'claude' ? 'default_claude_max_20x' : 'promax',
          })),
          samples.map((s) => ({ ...s, window })),
          { ...options, window, multiplier },
          collection
        );
        const total = data.combined!.all.series!;
        expect(total.capacityPoints).toBe(data.pools.reduce((sum, p) => sum + p.capacityPoints, 0));
        expect(total.remainingPoints).toBe(
          data.pools.reduce((sum, p) => sum + p.remainingPoints!, 0)
        );
        expect(total.capacityPoints).toBe(7000);
        expect(total.remainingPoints).toBe(5360);
        expect(total.projected.at(-1)?.atMs).toBe(
          Math.max(...data.pools.map((pool) => pool.projected.at(-1)!.atMs))
        );
        expect(total.projected.at(-1)!.atMs).toBeLessThanOrEqual(data.toMs);
      }
  });
});
