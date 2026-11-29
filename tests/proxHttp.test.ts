import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHandler, parseOptions } from '../server/app';
import type { QuotaStore } from '../server/quota/store';

const dirs: string[] = [];
afterEach(() => {
  setSystemTime();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'prox-http-test-'));
  dirs.push(dir);
  const keyFile = join(dir, 'key');
  writeFileSync(keyFile, 'synthetic-test-key', { mode: 0o600 });
  let reads = 0;
  let refreshes = 0;
  const targeted: string[] = [];
  const store = {
    listAccounts: () => {
      reads++;
      return [];
    },
    listSamples: () => [],
    latestSamples: () => [],
    firstSampleAtMs: () => null,
    firstSampleTimes: () => new Map(),
    listProviderCatalog: () => [],
    listPoolProfiles: () => [],
  } as unknown as QuotaStore;
  const collector = {
    refreshing: false,
    lastRefreshAtMs: null,
    nextRefreshAtMs: 0,
    issues: [],
    refreshAccount: async (id: string) => {
      targeted.push(id);
      return true;
    },
    refresh: async () => {
      refreshes++;
    },
  };
  const handler = createHandler({ store, collector, keyFile, now: () => Date.UTC(2026, 9, 27) });
  const request = (path: string, auth = true, method = 'GET') =>
    handler(
      new Request('http://localhost' + path, {
        method,
        headers: auth ? { Authorization: 'Bearer synthetic-test-key' } : {},
      })
    );
  return {
    request,
    handler,
    targeted,
    keyFile,
    store,
    reads: () => reads,
    refreshes: () => refreshes,
  };
}
describe('quota history HTTP boundary', () => {
  test('targeted refresh validates bounded JSON and awaits the account result', async () => {
    const f = fixture();
    const send = (body: string) =>
      f.handler(
        new Request('http://localhost/v1/refresh', {
          method: 'POST',
          headers: { Authorization: 'Bearer synthetic-test-key' },
          body,
        })
      );
    const response = await send(JSON.stringify({ accountId: 'account' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ refreshed: true, retryAtMs: null });
    expect(f.targeted).toEqual(['account']);
    for (const body of [
      'null',
      '[]',
      '{',
      JSON.stringify({ accountId: '' }),
      JSON.stringify({ accountId: 4 }),
      JSON.stringify({ accountId: 'a'.repeat(513) }),
      JSON.stringify({ accountId: 'ok', padding: 'x'.repeat(4096) }),
    ]) {
      expect((await send(body)).status).toBe(400);
    }
    expect(f.targeted).toEqual(['account']);
    expect(f.request('/v1/refresh', true, 'POST').status).toBe(202);
    expect(f.refreshes()).toBe(1);
  });
  test('a refresh without an accountId stays a full refresh, whatever its body', async () => {
    // Pages loaded before this change post `{}`; an empty POST may still carry a body stream.
    const f = fixture();
    for (const body of ['', '{}', '  ']) {
      const response = await f.handler(
        new Request('http://localhost/v1/refresh', {
          method: 'POST',
          headers: { Authorization: 'Bearer synthetic-test-key' },
          body,
        })
      );
      expect(response.status).toBe(202);
    }
    expect(f.targeted).toEqual([]);
    expect(f.refreshes()).toBe(3);
  });
  test('fractional forecast depletion returns a dashboard instead of HTTP 503', async () => {
    const f = fixture();
    const now = Date.UTC(2026, 9, 27);
    f.store.listAccounts = () => [
      {
        id: 'fixture',
        provider: 'claude',
        name: 'fixture',
        email: null,
        disabled: false,
        retired: false,
        lastSeenAtMs: now,
        lastErrorAtMs: null,
      },
    ];
    f.store.listSamples = () =>
      [67, 14].map((remainingPercent, index) => ({
        accountId: 'fixture',
        window: 'five-hour',
        observedAtMs: now - (1 - index) * 600_000,
        remainingPercent,
        resetAtMs: now + 7_200_000,
        periodHours: 5,
      }));
    const response = f.request('/v1/pools?window=five-hour');
    expect(response.status).toBe(200);
    expect((await response.json()).pools[0].forecastState).toBe('ready');
  });
  /** Ultra accounts on one hub; `failing` last reported five days ago (by default), before the chart range. */
  const outage = (
    withHealthy: boolean,
    resetAtMs = Date.UTC(2026, 9, 29),
    failingReadAtMs = Date.UTC(2026, 9, 22)
  ) => {
    const f = fixture();
    const now = Date.UTC(2026, 9, 27);
    const ultra = (id: string, lastErrorAtMs: number | null) => ({
      id,
      provider: 'claude',
      name: id,
      email: null,
      plan: 'default_claude_max_20x',
      disabled: false,
      retired: false,
      lastSeenAtMs: now,
      lastErrorAtMs,
    });
    f.store.listAccounts = () => [
      ...(withHealthy ? [ultra('healthy', null)] : []),
      ultra('failing', now - 60_000),
    ];
    const reading = (
      accountId: string,
      window: string,
      observedAtMs: number,
      remaining: number | null
    ) => ({
      accountId,
      window,
      observedAtMs,
      remainingPercent: remaining,
      resetAtMs: remaining === null ? null : resetAtMs,
      periodHours: remaining === null ? null : 168,
    });
    const all = [
      ...(withHealthy ? [60, 50] : []).flatMap((remaining, index) => {
        const at = now - (1 - index) * 600_000;
        return [
          reading('healthy', 'weekly', at, remaining),
          reading('healthy', 'five-hour', at, null),
        ];
      }),
      reading('failing', 'weekly', failingReadAtMs, 40),
      reading('failing', 'five-hour', failingReadAtMs, null),
    ];
    f.store.listSamples = ((fromMs: number, toMs: number, window: string) =>
      all.filter(
        (s) => s.window === window && s.observedAtMs >= fromMs && s.observedAtMs <= toMs
      )) as unknown as QuotaStore['listSamples'];
    f.store.latestSamples = (() =>
      all.filter(
        (s) =>
          !all.some(
            (o) =>
              o.accountId === s.accountId &&
              o.window === s.window &&
              o.observedAtMs > s.observedAtMs
          )
      )) as unknown as QuotaStore['latestSamples'];
    f.store.firstSampleTimes = ((window: string) => {
      const first = new Map<string, number>();
      for (const s of all)
        if (s.window === window)
          first.set(s.accountId, Math.min(first.get(s.accountId) ?? Infinity, s.observedAtMs));
      return first;
    }) as unknown as QuotaStore['firstSampleTimes'];
    return f;
  };
  test('an account failing for longer than the chart range keeps its last reading', async () => {
    const f = outage(true);
    const weekly = (await f.request('/v1/pools').json()).pools[0];
    expect(weekly.accounts.map((a: { status: string }) => a.status)).toEqual(['error', 'ok']);
    expect(weekly.remainingPoints).toBe((40 + 50) * 20);
    expect(weekly.recorded.at(-1).remainingPoints).toBe((40 + 50) * 20);
    expect(weekly.projected.length).toBeGreaterThan(0);
    const fiveHour = (await f.request('/v1/pools?window=five-hour').json()).pools[0];
    expect(fiveHour.forecastState).toBe('no-limit');
  });
  test('a lone account failing for longer than the chart range keeps its history drawn', async () => {
    const body = await outage(false).request('/v1/pools').json();
    const weekly = body.pools[0];
    expect(weekly.remainingPoints).toBe(40 * 20);
    expect(weekly.recorded.length).toBeGreaterThan(0);
    expect(
      weekly.recorded.every((p: { remainingPoints: number }) => p.remainingPoints === 800)
    ).toBe(true);
    expect(body.combined.all.series.recorded.length).toBeGreaterThan(0);
  });
  test('a lone failing account steps up at its reset, where it happened', async () => {
    // Mid-range, and five minutes after the range starts (no gap fill before it).
    for (const reset of [Date.UTC(2026, 9, 25), Date.UTC(2026, 9, 24, 0, 5)]) {
      const { pools } = await outage(false, reset).request('/v1/pools').json();
      const recorded: { atMs: number; remainingPoints: number }[] = pools[0].recorded;
      expect(recorded.filter((p) => p.atMs < reset).every((p) => p.remainingPoints === 800)).toBe(
        true
      );
      expect(recorded.filter((p) => p.atMs >= reset).every((p) => p.remainingPoints === 2000)).toBe(
        true
      );
      expect(recorded.find((p) => p.atMs === reset - 1)?.remainingPoints).toBe(800);
      expect(recorded.find((p) => p.atMs === reset)?.remainingPoints).toBe(2000);
    }
  });
  test('a range that ends before the failing account first reported draws no line', async () => {
    // Its only reading is two days old; the view two weeks back ends before it.
    const f = outage(false, undefined, Date.UTC(2026, 9, 25));
    const { pools } = await f.request('/v1/pools?offsetDays=-14').json();
    expect(pools[0].recorded).toEqual([]);
  });
  test('authentication runs before disclosure and refresh work', () => {
    const f = fixture();
    expect(f.request('/v1/pools?reveal=true', false).status).toBe(401);
    expect(f.request('/v1/refresh', false, 'POST').status).toBe(401);
    expect(f.reads()).toBe(0);
    expect(f.refreshes()).toBe(0);
    expect(f.request('/healthz', false).status).toBe(200);
  });
  test('accepts the current key, fails closed on key loss and rotates without restarting', () => {
    const f = fixture();
    expect(f.request('/v1/pools').status).toBe(200);
    setSystemTime(new Date(Date.now() + 5000));
    writeFileSync(f.keyFile, 'rotated-test-key');
    expect(f.request('/v1/pools').status).toBe(401);
    setSystemTime(new Date(Date.now() + 5000));
    rmSync(f.keyFile);
    expect(f.request('/v1/pools').status).toBe(503);
  });
  test('reads the key file once across many requests, then rereads after the TTL', () => {
    const f = fixture();
    const spy = spyOn(fs, 'readFileSync');
    try {
      for (let i = 0; i < 50; i++) expect(f.request('/v1/pools').status).toBe(200);
      expect(spy.mock.calls.filter(([path]) => path === f.keyFile)).toHaveLength(1);
      setSystemTime(new Date(Date.now() + 5000));
      expect(f.request('/v1/pools').status).toBe(200);
      expect(spy.mock.calls.filter(([path]) => path === f.keyFile)).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });
  test('an empty or missing key file is never cached as a key', () => {
    const f = fixture();
    expect(f.request('/v1/pools').status).toBe(200);
    setSystemTime(new Date(Date.now() + 5000));
    writeFileSync(f.keyFile, '\n');
    expect(f.request('/v1/pools').status).toBe(503);
    writeFileSync(f.keyFile, 'synthetic-test-key');
    expect(f.request('/v1/pools').status).toBe(200);
  });
  test('bounded filters and no-store responses prevent unbounded reads and browser caching', async () => {
    const f = fixture();
    for (const invalid of [
      'lookback=999',
      'multiplier=-1',
      'offsetDays=15',
      'offsetDays=1.5',
      'window=monthly',
      'reveal=yes',
      'lookback=1&lookback=3',
    ]) {
      expect(f.request('/v1/pools?' + invalid).status).toBe(400);
    }
    expect(f.reads()).toBe(0);
    const response = f.request('/v1/pools?window=five-hour&reveal=false');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect((await response.json()).pools).toHaveLength(2);
  });
  test('refresh is a separate authenticated POST, never a side effect of a GET', () => {
    const f = fixture();
    expect(f.request('/v1/refresh').status).toBe(404);
    expect(f.request('/v1/refresh', true, 'POST').status).toBe(202);
    expect(f.refreshes()).toBe(1);
  });
  test('filter defaults do not reveal account names', () => {
    expect(parseOptions(new URLSearchParams(), 123)).toEqual({
      nowMs: 123,
      window: 'weekly',
      lookbackHours: 3,
      multiplier: 1,
      offsetDays: 0,
      reveal: false,
    });
  });
});
