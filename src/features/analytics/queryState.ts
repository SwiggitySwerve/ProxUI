import type { AnalyticsQuery, AnalyticsResponse } from '@/domain/analytics/types';
import { MAX_RANGE_DAYS } from '@/domain/analytics/rangeLimits';
import {
  canonicalTimeZone,
  dateStart,
  inRangeBucketTime,
  isKnownTimeZone,
  localDayStart,
  nextLocalDay,
  wholeHourZone,
} from '@/domain/analytics/timeZone';

export const ranges = ['1h', '24h', 'today', 'yesterday', '7d', '30d'] as const;
/** A preset, or `custom`: the calendar days the user picked. */
export type AnalyticsRange = (typeof ranges)[number] | 'custom';
/** First and last calendar day of a custom range, both included, as `YYYY-MM-DD`. */
export interface CustomDays {
  from: string;
  to: string;
}
/** Auto lets the range pick: hours up to a day, days beyond. The server buckets only hour or day. */
export const buckets = ['auto', 'hour', 'day'] as const;
export type AnalyticsBucket = (typeof buckets)[number];
const DAY = 86_400_000;
const rangeMilliseconds: Record<'1h' | '24h' | '7d' | '30d', number> = {
  '1h': 3_600_000,
  '24h': DAY,
  '7d': 7 * DAY,
  '30d': 30 * DAY,
};
export const analyticsTabs = [
  'overview',
  'tokens',
  'cost',
  'performance',
  'routing',
  'requests',
  'rates',
] as const;
export type AnalyticsTab = (typeof analyticsTabs)[number];
export function analyticsTab(value: string | null): AnalyticsTab {
  return analyticsTabs.find((tab) => tab === value) ?? 'overview';
}
/** A real calendar date in `YYYY-MM-DD` form as a UTC day number, or null. */
function dayNumber(date: unknown): number | null {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const ms = Date.parse(`${date}T00:00:00Z`);
  // Date.parse rolls 2026-02-30 over in some engines; the round trip rejects it.
  return Number.isFinite(ms) && ms > 0 && new Date(ms).toISOString().startsWith(date)
    ? ms / DAY
    : null;
}
/** Days a custom range covers, both ends included; null when a date is invalid or they are reversed. */
export function customDayCount(from: unknown, to: unknown): number | null {
  const [start, end] = [dayNumber(from), dayNumber(to)];
  return start === null || end === null || end < start ? null : end - start + 1;
}
/** Picked days from the address or storage: valid and within the longest range, or null. */
export function customDays(from: unknown, to: unknown): CustomDays | null {
  const count = customDayCount(from, to);
  return count !== null && count <= MAX_RANGE_DAYS.day
    ? { from: from as string, to: to as string }
    : null;
}
/** Counted in calendar days, so the same dates never change bucket size as today fills up. */
export function hourlyFits(days?: CustomDays | null): boolean {
  return !days || (customDayCount(days.from, days.to) ?? 0) <= MAX_RANGE_DAYS.hour;
}
export function rangeQuery(
  range: AnalyticsRange,
  now: number,
  bucket: AnalyticsBucket = 'auto',
  zone = 'UTC',
  days?: CustomDays | null
): AnalyticsQuery {
  const bounds = (inZone: string): [number, number] => {
    const midnight = localDayStart(inZone, now);
    if (range === 'custom') {
      if (!days) return [now - DAY, now];
      // A day still ahead in this zone (the pick was made in another one) starts today at most.
      const start = Math.min(dateStart(inZone, days.from), midnight);
      return [start, Math.min(nextLocalDay(inZone, dateStart(inZone, days.to)), now)];
    }
    return range === 'today'
      ? [midnight, now]
      : range === 'yesterday'
        ? [localDayStart(inZone, midnight - 1), midnight]
        : [now - rangeMilliseconds[range], now];
  };
  let effective = zone !== 'UTC' && isKnownTimeZone(zone) ? canonicalTimeZone(zone) : 'UTC';
  let [from, to] = bounds(effective);
  // Only fall back to UTC when this selected range contains a part-hour offset, and rebuild
  // Today/Yesterday bounds in UTC when it does.
  if (effective !== 'UTC' && !wholeHourZone(effective, from, to)) {
    effective = 'UTC';
    [from, to] = bounds('UTC');
  }
  return {
    from_ms: from,
    to_ms: to,
    time_zone: effective,
    granularity:
      // Long custom ranges only come in days.
      range === 'custom' && !hourlyFits(days)
        ? 'day'
        : bucket !== 'auto'
          ? bucket
          : to - from > 2 * DAY + 3_600_000
            ? 'day'
            : 'hour',
    outcome: 'all',
    limit: 25,
  };
}
/** A provider named in the address: short, non-empty text only. */
export function addressProvider(value: string | null): string | undefined {
  const text = value?.trim();
  return text && text.length <= 200 ? text : undefined;
}
type Filters = Pick<AnalyticsQuery, 'provider' | 'model' | 'outcome' | 'search'>;
/** A provider in the address starts a fresh view: remembered model, search and outcome would silently narrow its totals. */
export function startingFilters(provider: string | undefined, saved: Partial<Filters>): Filters {
  return provider
    ? { provider, model: undefined, outcome: 'all', search: undefined }
    : {
        provider: saved.provider,
        model: saved.model,
        outcome: saved.outcome ?? 'all',
        search: saved.search,
      };
}
/** The window the answer covers: a served snapshot can end before the page's own clock. */
export function shownWindow(
  query: Pick<AnalyticsQuery, 'from_ms' | 'to_ms'>,
  data?: Partial<Pick<AnalyticsResponse, 'from_ms' | 'to_ms'>>
) {
  return { from_ms: data?.from_ms ?? query.from_ms, to_ms: data?.to_ms ?? query.to_ms };
}
export function withoutCursor(query: AnalyticsQuery): AnalyticsQuery {
  const filters = { ...query };
  delete filters.before_id;
  delete filters.before_ms;
  return filters;
}
/** A bucket click uses the same half-open UTC interval as the server's rollup. */
export function bucketQuery(query: AnalyticsQuery, bucket: number): AnalyticsQuery {
  // A local day can be 23 or 25 hours long; it ends at the next local midnight.
  const end =
    query.granularity === 'day' ? nextLocalDay(query.time_zone, bucket) : bucket + 3_600_000;
  return {
    ...withoutCursor(query),
    from_ms: inRangeBucketTime(bucket, query.from_ms),
    to_ms: Math.min(query.to_ms, end),
  };
}
/**
 * A chart bucket comes from the snapshot the server answered with, which can cover a slightly
 * different window than the page asked for; the drilldown clips to that served window.
 */
export function servedBucketQuery(
  query: AnalyticsQuery,
  data: Pick<AnalyticsResponse, 'from_ms' | 'to_ms' | 'granularity'>,
  bucket: number
): AnalyticsQuery {
  return bucketQuery(
    { ...query, ...shownWindow(query, data), granularity: data.granularity },
    bucket
  );
}
export function nextPageQuery(
  query: AnalyticsQuery,
  page: AnalyticsResponse['requests']
): AnalyticsQuery | null {
  if (!page.has_more || page.next_before_ms === null || page.next_before_id === null) return null;
  return { ...query, before_ms: page.next_before_ms, before_id: page.next_before_id };
}
