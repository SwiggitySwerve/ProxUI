import { afterEach, expect, test } from 'bun:test';
import { queryAnalytics } from '../server/usage/analytics';
import { parseAnalyticsQuery, validateAnalyticsQuery } from '../server/usage/validate';
import { parseRateBook } from '../server/usage/rates';
import { estimateCost } from '../server/usage/pricing';
import { USAGE_FLAG } from '../server/usage/types';
import {
  analyticsStore,
  BASE,
  book,
  event,
  query,
  rates,
  rateState,
} from './helpers/usageAnalytics';

let fixture: ReturnType<typeof analyticsStore>;
afterEach(() => fixture?.close());
const setup = () => (fixture = analyticsStore());

test('CPAMP bounds, strict JSON and UTC narrowing', () => {
  const valid = query();
  for (const patch of [
    { from_ms: 0 },
    { to_ms: BASE },
    { to_ms: BASE + 32 * 86400000 },
    { from_ms: 253402300799998, to_ms: 253402300800000 },
    { granularity: 'minute' },
    { outcome: 'unknown' },
    { time_zone: 'Asia/Kolkata' },
    { time_zone: 'Not/AZone' },
    { time_zone: 'Europe/London\u0000' },
    { limit: 201 },
    { limit: -1 },
    { limit: 1.5 },
    { before_ms: BASE },
    { before_id: 1 },
    { before_ms: BASE + 86400000, before_id: 1 },
    { before_ms: BASE, before_id: 0 },
    { before_ms: BASE, before_id: 2 ** 53 },
    { search: 'é'.repeat(129) },
    { search: 'a\u0085b' },
    { provider: 'a'.repeat(129) },
    { model: 'a'.repeat(257) },
    { catalog: Array(1001).fill({}) },
    { unknown: true },
    { catalog: [{ id: 'x', provider: 'p', instance_id: 'i', secret: 'x' }] },
    { catalog: [{ id: '', provider: 'p', instance_id: 'i' }] },
  ])
    expect(() => validateAnalyticsQuery({ ...valid, ...patch })).toThrow();
  for (const suffix of [' {}', ' true', ' trailing'])
    expect(() => parseAnalyticsQuery(JSON.stringify(valid) + suffix)).toThrow();
  // Whole-hour zones name local days; a half-hour offset could not keep hours exact.
  expect(query({ time_zone: 'America/New_York' }).time_zone).toBe('America/New_York');
  expect(query({ limit: 0 }).limit).toBe(100);
  expect(query({ limit: 200, search: 'é'.repeat(128), to_ms: BASE + 31 * 86400000 }).limit).toBe(
    200
  );
});
test('one read snapshot covers aggregates, latency, request page, selectors and coverage', () => {
  const f = setup();
  f.insert([event(1)]);
  const response = queryAnalytics(f.db, query(), rateState(), {
    afterAggregate: () => {
      f.insert([event(2, { latencyMs: 99999, model: 'new-model', provider: 'new-provider' })], 2);
      f.store.recordGap({ instance: 'new', fromMs: BASE, toMs: BASE + 100, reason: 'test' });
    },
  });
  expect(response.summary.calls).toBe(1);
  expect(response.requests.total_count).toBe(1);
  expect(response.requests.items).toHaveLength(1);
  expect(response.summary.p95_latency_ms).toBe(1500);
  expect(response.filter_options.models).toEqual(['client-claude']);
  expect(response.coverage.raw_complete).toBe(true);
  expect(response.coverage.limitations.some((text) => text.includes('imported'))).toBe(false);
  expect(queryAnalytics(f.db, query(), rateState()).summary.calls).toBe(2);
});
test('CPAMP whole scope, same-timestamp paging, supplementary exclusion and safe fields', () => {
  const f = setup();
  f.insert([
    event(1),
    event(2, { failed: true, statusCode: 429 }),
    event(3, { recordKind: 2 }),
    event(4, {
      billingModel: 'missing',
      model: 'missing',
      requestedModel: 'missing',
      provider: 'codex',
      instance: null,
    }),
  ]);
  let q = query({
    limit: 1,
    catalog: [{ instance_id: 'i', instance_label: 'I', provider: 'claude', id: 'unused' }],
  });
  let response = queryAnalytics(f.db, q, rateState());
  expect(response.summary.calls).toBe(3);
  expect(response.summary.failure_calls).toBe(1);
  expect(response.summary.cost).toMatchObject({
    status: 'partial',
    priced_calls: 2,
    unpriced_calls: 1,
    reasons: expect.arrayContaining(['legacy-record-kind-unknown', 'model-rate-unavailable']),
  });
  expect(response.timeline[0].calls).toBe(3);
  expect(response.models).toHaveLength(2);
  expect(response.rates[0]).toMatchObject({ id: 'unused', registered: true });
  expect(response.coverage.source_attribution).toBe('unavailable');
  const seen: string[] = [];
  while (true) {
    seen.push(...response.requests.items.map((r) => r.execution_id!));
    if (!response.requests.has_more) break;
    q = query({
      limit: 1,
      before_ms: response.requests.next_before_ms,
      before_id: response.requests.next_before_id,
    });
    response = queryAnalytics(f.db, q, rateState());
    expect(response.summary.calls).toBe(3);
  }
  expect(new Set(seen).size).toBe(3);
  expect(response.coverage.source_attribution).toBe('partial');
  expect(response.requests.items[0].cost.status).toBe('estimated');
  const failed = queryAnalytics(f.db, query({ outcome: 'failed' }), rateState());
  expect(failed.requests.items[0].error_summary).toBe('Upstream HTTP 429');
  expect(failed.filter_options.models).toEqual(['client-claude', 'missing']);
  const json = JSON.stringify(failed);
  for (const secret of ['api_key_hash', 'input_uncached', 'raw_json', 'AUTH_SENTINEL'])
    expect(json).not.toContain(secret);
});
test('per-event context bands, candidate precedence and service tiers equal independent event pricing', () => {
  const f = setup();
  const rateBook = parseRateBook({
    version: 1,
    models: {
      'claude-test-4': {
        ...rates,
        context_tiers: [
          { ...rates, input: 4, above_input_tokens: 1000 },
          { ...rates, input: 10, above_input_tokens: 2000 },
        ],
        service_tiers: [{ ...rates, input: 8, names: ['priority', 'fast'] }],
      },
      'base-only': rates,
      'alias(high)': { ...rates, input: 7 },
    },
  });
  const events = [1000, 1001, 2000, 2001, 500, 500].map((input, i) =>
    event(i, {
      tier: i % 2 ? 'priority' : 'standard',
      tokens: {
        inputTotal: input,
        inputUncached: input - 100,
        cacheRead: 80,
        cacheWrite: 20,
        outputTotal: 100,
        reasoning: 5,
        total: input + 100,
      },
    })
  );
  events.push(event(10, { billingModel: 'base-only', tokens: events[3].tokens }));
  events.push(
    event(11, { billingModel: 'missing', model: 'alias', requestedModel: 'alias(high)' })
  );
  f.insert(events);
  const response = queryAnalytics(f.db, query(), rateState(rateBook));
  const expected = events.reduce(
    (sum, row) =>
      sum +
      (estimateCost(
        {
          model: row.model,
          billingModel: row.billingModel,
          requestedModel: row.requestedModel,
          tier: row.tier,
          tokens: row.tokens,
          usageFlags: row.usageFlags,
          recordKind: row.recordKind,
        },
        rateBook
      ).usd ?? 0),
    0
  );
  expect(response.summary.cost.usd!).toBeCloseTo(expected, 12);
  expect(response.requests.items.reduce((sum, row) => sum + row.cost.usd!, 0)).toBeCloseTo(
    expected,
    12
  );
  expect(response.coverage.price_revision).toBe(rateState(rateBook).price_revision!);
  // Several base-band events sum above a threshold; none may be repriced as long context.
  expect(response.summary.cost.reasons).toEqual([
    'usage-presence-unknown',
    'legacy-record-kind-unknown',
  ]);
});
test('presence nulls, speed, diagnostics and unknown provider/trace provenance', () => {
  const f = setup();
  f.insert([
    event(1, {
      usageFlags: 0,
      tokens: {
        inputTotal: 123,
        inputUncached: 123,
        outputTotal: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        total: 123,
      },
      provider: 'payload-provider',
      traceId: 'payload-trace',
      userAgent: 'client api_key=AUTH_SENTINEL',
      path: '/v1/messages?key=PATH_SENTINEL',
      failed: true,
      statusCode: 0,
    }),
    event(2, {
      usageFlags:
        USAGE_FLAG.presenceReported |
        USAGE_FLAG.fieldsPresent |
        USAGE_FLAG.inputTokens |
        USAGE_FLAG.outputTokens,
      tokens: {
        inputTotal: 0,
        inputUncached: 0,
        cacheRead: 0,
        cacheWrite: 0,
        outputTotal: 0,
        reasoning: 0,
        total: 0,
      },
    }),
  ]);
  const items = queryAnalytics(f.db, query(), rateState()).requests.items;
  expect(items[0]).toMatchObject({
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: null,
    uncached_input_tokens: null,
    output_tokens_per_second: 0,
  });
  expect(items[1]).toMatchObject({
    input_tokens: 123,
    output_tokens: null,
    cache_read_tokens: null,
    usage_presence: 'unknown',
    usage_fields: null,
    trace_id: 'payload-trace',
    provider: 'payload-provider',
    error_summary: 'Execution failed',
    user_agent: 'client api_key=[redacted]',
    path: '/v1/messages',
    output_tokens_per_second: null,
  });
  expect(JSON.stringify(items)).not.toContain('SENTINEL');
});
test('coverage reports only overlapping gaps, pruning, imports, rate failure and unknown normalization', () => {
  const f = setup();
  f.insert([event(1, { provider: 'other' })], 2);
  f.store.setMeta('retention_floor_ms', String(BASE + 10));
  f.store.recordGap({ instance: 'primary', fromMs: BASE + 10, toMs: BASE + 20, reason: 'test' });
  f.store.recordGap({ instance: 'outside', fromMs: BASE - 100, toMs: BASE, reason: 'test' });
  const response = queryAnalytics(f.db, query(), rateState(book, 'invalid file'));
  expect(response.coverage.raw_complete).toBe(false);
  expect(response.coverage.limitations.join('\n')).toContain('primary');
  expect(response.coverage.limitations.join('\n')).not.toContain('outside');
  for (const reason of ['pruned', 'imported', 'rate book failed', 'unknown provider', 'in flight'])
    expect(response.coverage.limitations.join('\n')).toContain(reason);
  expect(response.coverage.limitations.join('\n')).not.toContain('successive reads');
  expect(
    queryAnalytics(f.db, query({ from_ms: BASE + 20 }), rateState()).coverage.raw_complete
  ).toBe(true);
});
test('raw_complete ignores only gaps that an exact import marked filled, and keeps listing them', () => {
  const f = setup();
  f.insert([event(1)]);
  f.store.recordGap({
    instance: 'filled-source',
    fromMs: BASE + 10,
    toMs: BASE + 20,
    reason: 'test',
  });
  f.store.recordGap({
    instance: 'open-source',
    fromMs: BASE + 30,
    toMs: BASE + 40,
    reason: 'test',
  });
  const open = queryAnalytics(f.db, query(), rateState());
  expect(open.coverage.raw_complete).toBe(false);
  const [first] = f.store.unfilledGaps();
  expect(f.store.markGapsFilled([first.id], 'import', BASE + 99)).toBe(1);
  const partly = queryAnalytics(f.db, query(), rateState());
  // The second gap still overlaps the range, so only the filled gap's sentence goes away.
  expect(partly.coverage.raw_complete).toBe(false);
  expect(partly.coverage.limitations.join('\n')).not.toContain('filled-source');
  expect(partly.coverage.limitations.join('\n')).toContain('open-source');
  f.store.markGapsFilled(
    f.store.unfilledGaps().map((gap) => gap.id),
    'reconcile',
    BASE + 100
  );
  const filled = queryAnalytics(f.db, query(), rateState());
  expect(filled.coverage.raw_complete).toBe(true);
  expect(filled.coverage.limitations.join('\n')).not.toContain('Known collection gap');
  // The rows and the audit trail stay; a second fill never rewrites the first job's record.
  expect(f.store.markGapsFilled([first.id], 'reconcile', BASE + 200)).toBe(0);
  expect(
    f.db.query('SELECT id, filled_at_ms, filled_by FROM ingest_gaps ORDER BY id').all()
  ).toEqual([
    { id: 1, filled_at_ms: BASE + 99, filled_by: 'import' },
    { id: 2, filled_at_ms: BASE + 100, filled_by: 'reconcile' },
  ]);
});
test('empty scope remains unavailable with null timing and no cursor', () => {
  const f = setup();
  const result = queryAnalytics(f.db, query(), rateState());
  expect(result.summary.cost).toEqual({
    usd: null,
    status: 'unavailable',
    reasons: ['no-retained-events'],
  });
  expect(result.summary.average_latency_ms).toBeNull();
  expect(result.summary.p95_latency_ms).toBeNull();
  expect(result.timeline).toEqual([]);
  expect(result.requests).toEqual({
    items: [],
    total_count: 0,
    has_more: false,
    next_before_ms: null,
    next_before_id: null,
  });
});
test('CPAMP status and reason cases survive SQL grouping and request projection', () => {
  const f = setup();
  const rateBook = parseRateBook({
    version: 1,
    models: {
      paid: rates,
      free: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      empty: { input: null, output: null, cache_read: null, cache_write: null },
      incomplete: { input: null, output: null, cache_read: 0.5, cache_write: null },
      'no-cache-read': { ...rates, cache_read: null },
    },
  });
  const complete = Object.values(USAGE_FLAG).reduce((a, b) => a | b, 0);
  const zero = {
    inputTotal: 0,
    inputUncached: 0,
    cacheRead: 0,
    cacheWrite: 0,
    outputTotal: 0,
    reasoning: 0,
    total: 0,
  };
  const cases = [
    { model: 'paid', status: 'estimated', reasons: [] },
    { model: 'free', status: 'explicit-zero', reasons: [] },
    { model: 'missing', status: 'unpriced', reasons: ['model-rate-unavailable'] },
    { model: 'empty', status: 'unpriced', reasons: ['model-rates-not-configured'] },
    {
      model: 'incomplete',
      status: 'partial',
      reasons: ['input-rate-unavailable', 'output-rate-unavailable'],
    },
    { model: 'no-cache-read', status: 'partial', reasons: ['cache-read-rate-unavailable'] },
    {
      model: 'paid',
      status: 'partial',
      tier: 'bogus',
      reasons: ['service-tier-rate-not-explicit'],
    },
    {
      model: 'paid',
      status: 'partial',
      flags: 0,
      reasons: ['usage-presence-unknown', 'usage-components-unreported'],
    },
    {
      model: 'paid',
      status: 'unavailable',
      flags: 0,
      tokens: zero,
      reasons: ['usage-presence-unknown'],
    },
    {
      model: 'paid',
      status: 'partial',
      flags: complete & ~USAGE_FLAG.breakdownComplete,
      reasons: ['usage-components-unreported'],
    },
    { model: 'paid', status: 'estimated', recordKind: 0, reasons: [] },
  ] as const;
  f.insert(
    cases.map((c, i) =>
      event(i, {
        billingModel: c.model,
        model: c.model,
        requestedModel: c.model,
        tier: 'tier' in c ? c.tier : 'standard',
        usageFlags: 'flags' in c ? c.flags : complete,
        ...('tokens' in c ? { tokens: c.tokens } : {}),
        recordKind: 'recordKind' in c ? c.recordKind : 1,
      })
    )
  );
  const response = queryAnalytics(f.db, query(), rateState(rateBook));
  for (const [i, c] of cases.entries()) {
    const row = response.requests.items.find((r) => r.execution_id === event(i).executionId)!;
    expect(row.cost, `case ${i}`).toMatchObject({ status: c.status, reasons: [...c.reasons] });
  }
  expect(response.summary.cost).toMatchObject({
    status: 'partial',
    priced_calls: 9,
    unpriced_calls: 2,
  });
  // Unknown presence remains a limitation even when positive counters price its group subtotal.
  expect(response.summary.cost.reasons).toContain('usage-presence-unknown');
});

test('the provider split adds up to the timeline, and models name the providers that served them', () => {
  const f = setup();
  const HOUR = 3600000;
  const start = Math.floor(BASE / HOUR) * HOUR;
  f.insert([
    event(1),
    event(2, { provider: 'codex', model: 'gpt-5', tsMs: BASE + 1 }),
    event(3, { provider: 'codex', model: 'gpt-5', tsMs: BASE + HOUR + 5, failed: true }),
    // The same model through a second provider.
    event(4, { provider: 'antigravity', model: 'gpt-5', tsMs: BASE + HOUR + 6 }),
  ]);
  const response = queryAnalytics(f.db, query(), rateState());
  const split = response.provider_timeline!;
  expect(split.map((p) => [p.bucket_ms - start, p.provider, p.calls])).toEqual([
    [0, 'claude', 1],
    [0, 'codex', 1],
    [HOUR, 'antigravity', 1],
    [HOUR, 'codex', 1],
  ]);
  // Parity: per bucket, every counted field sums to the existing timeline.
  for (const point of response.timeline) {
    const parts = split.filter((p) => p.bucket_ms === point.bucket_ms);
    for (const field of [
      'calls',
      'failure_calls',
      'input_tokens',
      'output_tokens',
      'cache_read_tokens',
      'cache_creation_tokens',
      'reasoning_tokens',
      'total_tokens',
    ] as const)
      expect(parts.reduce((sum, p) => sum + p[field], 0)).toBe(point[field]);
  }
  expect(
    split.find((p) => p.provider === 'codex' && p.bucket_ms === start + HOUR)!.failure_calls
  ).toBe(1);
  expect(Object.fromEntries(response.models.map((m) => [m.key, m.providers]))).toEqual({
    'client-claude': ['claude'],
    'gpt-5': ['antigravity', 'codex'],
  });
});

test('each provider bucket is priced, and its costs add up to the timeline and the provider', () => {
  const f = setup();
  const HOUR = 3600000;
  // One model through two providers, so provider costs cannot be taken from the model's.
  f.insert([
    event(1),
    event(2, { provider: 'antigravity', tsMs: BASE + 1 }),
    event(3, { tsMs: BASE + HOUR }),
    event(4, {
      provider: 'codex',
      model: 'no-rate',
      billingModel: 'no-rate',
      requestedModel: 'no-rate',
      tsMs: BASE + HOUR,
    }),
  ]);
  const response = queryAnalytics(f.db, query(), rateState());
  const split = response.provider_timeline!;
  const sum = (parts: typeof split) => parts.reduce((total, p) => total + (p.cost_usd ?? 0), 0);
  expect(response.summary.cost.usd).toBeGreaterThan(0);
  for (const point of response.timeline)
    expect(sum(split.filter((p) => p.bucket_ms === point.bucket_ms))).toBeCloseTo(
      point.cost.usd!,
      10
    );
  for (const provider of response.providers)
    expect(sum(split.filter((p) => p.provider === provider.key))).toBeCloseTo(
      provider.cost.usd ?? 0,
      10
    );
  // No rate is not free.
  expect(split.find((p) => p.provider === 'codex')!.cost_usd).toBeNull();
});

test('accounts and routes group by source and auth index, and add up to the summary', () => {
  const f = setup();
  const a = { instance: 'hub-a', authIndex: '7' };
  f.insert([
    event(1, { ...a, accountLabel: 'old@example.test' }),
    event(2, { ...a, accountLabel: 'one@example.test', model: 'gpt-5', provider: 'codex' }),
    event(3, { ...a, accountLabel: 'one@example.test', failed: true }),
    // Same auth index on another source is another credential.
    event(4, { instance: 'hub-b', authIndex: '7', accountLabel: 'two@example.test' }),
    event(5, { instance: null, authIndex: null, accountLabel: null }),
  ]);
  const response = queryAnalytics(f.db, query(), rateState());
  expect(
    response.accounts!.map((x) => [
      x.instance,
      x.auth_index,
      x.label,
      x.providers,
      x.calls,
      x.failure_calls,
    ])
  ).toEqual([
    ['hub-a', '7', 'one@example.test', ['claude', 'codex'], 3, 1],
    ['hub-b', '7', 'two@example.test', ['claude'], 1, 0],
    [null, null, null, ['claude'], 1, 0],
  ]);
  for (const field of ['calls', 'failure_calls'] as const)
    expect(response.accounts!.reduce((sum, x) => sum + x[field], 0)).toBe(response.summary[field]);
  expect(response.accounts!.reduce((sum, x) => sum + x.total_tokens, 0)).toBe(
    response.summary.total_tokens
  );
  expect(response.routes!.map((r) => [r.model, r.instance, r.calls])).toEqual([
    ['client-claude', 'hub-a', 2],
    ['client-claude', 'hub-b', 1],
    ['client-claude', null, 1],
    ['gpt-5', 'hub-a', 1],
  ]);
  // Filters apply to accounts as to every other total.
  const failed = queryAnalytics(f.db, query({ outcome: 'failed' }), rateState());
  expect(failed.accounts!.map((x) => [x.instance, x.calls])).toEqual([['hub-a', 1]]);
});

test('each account reports its most requests in flight at once', () => {
  const f = setup();
  const a = { instance: 'hub-a', authIndex: '7' };
  const t = BASE + 1000;
  f.insert([
    event(1, { ...a, tsMs: t, latencyMs: 1000 }),
    event(2, { ...a, tsMs: t + 100, latencyMs: 1000 }),
    event(3, { ...a, tsMs: t + 200, latencyMs: 50 }),
    // Starts after the first three finished.
    event(4, { ...a, tsMs: t + 5000, latencyMs: 10 }),
    // Another credential running at the same time is not counted with hub-a.
    event(5, { instance: 'hub-b', authIndex: '7', tsMs: t + 150, latencyMs: 1000 }),
  ]);
  const response = queryAnalytics(f.db, query(), rateState());
  const peaks = Object.fromEntries(
    response.accounts!.map((x) => [x.instance, [x.peak_in_flight, x.peak_at_ms]])
  );
  expect(peaks).toEqual({ 'hub-a': [3, t + 200], 'hub-b': [1, t + 150] });
});

test('equal-start events with a missing duration give the same peak regardless of insertion order', () => {
  const a = { instance: 'hub-a', authIndex: '7' };
  const t = BASE + 2000;
  for (const rows of [
    [event(1, { ...a, tsMs: t, latencyMs: null }), event(2, { ...a, tsMs: t, latencyMs: 500 })],
    [event(1, { ...a, tsMs: t, latencyMs: 500 }), event(2, { ...a, tsMs: t, latencyMs: null })],
  ]) {
    const f = setup();
    f.insert(rows);
    const response = queryAnalytics(f.db, query(), rateState());
    expect(response.accounts![0]).toMatchObject({ peak_in_flight: 2, peak_at_ms: t });
  }
});

test('hourly answers total events by local weekday and hour', () => {
  const f = setup();
  const HOUR = 3600000;
  // 2026-11-02 is a Monday. 14:30 UTC is 09:30 in New York (UTC-5 in November).
  const monday = Date.UTC(2026, 10, 2, 14, 30);
  f.insert([
    event(1, { tsMs: monday }),
    event(2, { tsMs: monday + 10 * 60_000 }),
    event(3, { tsMs: monday + 7 * 24 * HOUR }),
  ]);
  const q = (patch = {}) =>
    query({ from_ms: monday - HOUR, to_ms: monday + 8 * 24 * HOUR, ...patch });
  const slot = (response: ReturnType<typeof queryAnalytics>, weekday: number, hour: number) =>
    response.weekly!.find((s) => s.weekday === weekday && s.hour === hour)!.calls;
  const utc = queryAnalytics(f.db, q(), rateState());
  expect(utc.weekly).toHaveLength(168);
  expect(slot(utc, 1, 14)).toBe(3);
  const local = queryAnalytics(f.db, q({ time_zone: 'America/New_York' }), rateState());
  expect(slot(local, 1, 9)).toBe(3);
  expect(local.weekly!.reduce((sum, s) => sum + s.calls, 0)).toBe(local.summary.calls);
  // Daily answers have no hours to place.
  expect(queryAnalytics(f.db, q({ granularity: 'day' }), rateState()).weekly).toBeUndefined();
});

test('weekly totals label a clipped first bucket using the first instant inside the query', () => {
  const f = setup();
  // Australia/Lord_Howe jumps +10:30 -> +11:00 on 2026-10-03 at 15:30 UTC (Oct 4 02:00 -> 02:30).
  // Starting at 15:45 UTC is wholly +11:00; an event at 15:50 UTC is Sunday 02:50 (hour 2),
  // even though its UTC hour bucket 15:00 UTC started before the jump (01:30, hour 1).
  const from = Date.UTC(2026, 9, 3, 15, 45);
  const to = from + 3600000;
  f.insert([event(1, { tsMs: Date.UTC(2026, 9, 3, 15, 50) })]);
  const res = queryAnalytics(
    f.db,
    query({ from_ms: from, to_ms: to, time_zone: 'Australia/Lord_Howe', granularity: 'hour' }),
    rateState()
  );
  const slot = (weekday: number, hour: number) =>
    res.weekly!.find((s) => s.weekday === weekday && s.hour === hour)!.calls;
  expect(slot(0, 2)).toBe(1);
  expect(slot(0, 1)).toBe(0);
});
