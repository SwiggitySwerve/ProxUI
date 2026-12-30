import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { customDays, rangeQuery } from '../src/features/analytics/queryState';
import { parseAnalyticsUiState } from '../src/features/analytics/uiState';
import { analyticsDays } from '../src/features/analytics/format';
import { validateAnalyticsQuery } from '../server/usage/validate';

const HOUR = 3_600_000;
const now = Date.UTC(2026, 11, 30, 15);
const custom = (from: string, to: string, zone = 'UTC', bucket: 'auto' | 'hour' | 'day' = 'auto') =>
  rangeQuery('custom', now, bucket, zone, { from, to });

describe('Custom date range', () => {
  test('covers both chosen days whole, at the zone midnights', () => {
    expect(custom('2026-11-03', '2026-11-30')).toMatchObject({
      from_ms: Date.UTC(2026, 10, 3),
      to_ms: Date.UTC(2026, 11, 1),
      granularity: 'day',
    });
    // Clocks fall back on 1 Nov 2026 in New York: 04:00 UTC before, 05:00 after.
    expect(custom('2026-11-01', '2026-11-01', 'America/New_York')).toMatchObject({
      from_ms: Date.UTC(2026, 10, 1, 4),
      to_ms: Date.UTC(2026, 10, 2, 5),
      granularity: 'hour',
    });
    expect(custom('2026-11-03', '2026-11-03', 'Pacific/Kiritimati').from_ms).toBe(
      Date.UTC(2026, 10, 2, 10)
    );
  });
  test('a range ending today ends now, and a day still ahead in this zone is not empty', () => {
    expect(custom('2026-12-29', '2026-12-30').to_ms).toBe(now);
    const ahead = custom('2026-12-31', '2026-12-31');
    expect(ahead.from_ms).toBeLessThan(ahead.to_ms);
  });
  test('every range the picker accepts is one the server accepts', () => {
    for (const [from, to, bucket] of [
      ['2026-09-30', '2026-12-30', 'hour'], // 92 days: hours are not offered
      ['2026-10-15', '2026-11-14', 'hour'], // 31 days across the extra autumn hour
      ['2026-10-01', '2026-12-31', 'auto'],
    ] as const) {
      const query = custom(from, to, 'America/New_York', bucket);
      expect(() => validateAnalyticsQuery(query)).not.toThrow();
    }
    // Troll's clocks fall back two hours in October.
    const troll = custom('2026-10-01', '2026-10-31', 'Antarctica/Troll', 'hour');
    expect(troll.to_ms - troll.from_ms).toBe(746 * HOUR);
    expect(() => validateAnalyticsQuery(troll)).not.toThrow();
    expect(custom('2026-09-30', '2026-12-30', 'UTC', 'hour').granularity).toBe('day');
    expect(custom('2026-10-15', '2026-11-14', 'America/New_York', 'hour').granularity).toBe('hour');
  });
  test('32 chosen days are daily from the first minute of the last one', () => {
    for (const minutes of [30, 61]) {
      const at = Date.UTC(2026, 11, 30, 0, minutes);
      const days = { from: '2026-11-29', to: '2026-12-30' };
      expect(rangeQuery('custom', at, 'hour', 'UTC', days).granularity).toBe('day');
    }
  });
  test('the server still bounds hourly ranges to 31 days and daily ones to 92', () => {
    const query = custom('2026-11-03', '2026-11-30');
    const over = (days: number, granularity: string) => () =>
      validateAnalyticsQuery({
        ...query,
        granularity,
        to_ms: query.from_ms + days * 24 * HOUR + 3 * HOUR,
      });
    expect(over(31, 'hour')).toThrow('at most 31 days');
    expect(over(31, 'day')).not.toThrow();
    expect(over(92, 'day')).toThrow('at most 92 days');
  });
  test('reversed, unreal, too long or missing dates from an address or storage are ignored', () => {
    expect(customDays('2026-11-30', '2026-11-03')).toBeNull();
    expect(customDays('2026-02-30', '2026-03-02')).toBeNull();
    expect(customDays('2026-01-01', '2026-12-30')).toBeNull();
    expect(customDays(null, '2026-11-03')).toBeNull();
    const days = { from: '2026-11-03', to: '2026-11-30' };
    expect(parseAnalyticsUiState(JSON.stringify({ range: 'custom', days }))).toMatchObject({
      range: 'custom',
      days,
    });
    expect(parseAnalyticsUiState(JSON.stringify({ range: 'custom' })).range).toBeUndefined();
  });
  test('the label names the chosen days, not the midnight after them', () => {
    const label = analyticsDays({ from: '2026-11-03', to: '2026-11-30' }, 'en');
    expect(label).toContain('30, 2026');
    expect(label).not.toContain('Dec');
  });
  test('every metric has its own colour', () => {
    const views = readFileSync('src/features/analytics/AnalyticsViews.tsx', 'utf8');
    const scss = readFileSync('src/features/analytics/AnalyticsPage.module.scss', 'utf8');
    const inks = [...views.matchAll(/^ {2}\w+: 'var\((--analytics-[a-z0-9-]+)\)',$/gm)].map(
      ([, name]) => scss.match(new RegExp(`${name}: (#[0-9a-f]{6});`))![1]
    );
    expect(inks).toHaveLength(14);
    expect(new Set(inks).size).toBe(14);
  });
});
