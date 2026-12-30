import i18n from '@/i18n';
import { zoneName } from './displayZone';
import type { CustomDays } from './queryState';

/** Presentation only: quantities and prices are supplied by the accounting owner. */
export function analyticsNumber(
  value: number | null | undefined,
  locale: string,
  currency = false
) {
  if (value === null || value === undefined || !Number.isFinite(value))
    return i18n.t('analytics.unavailable_value', { lng: locale });
  return new Intl.NumberFormat(
    locale,
    currency
      ? { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 6 }
      : { maximumFractionDigits: 2 }
  ).format(value);
}
/** Money to the cent, for totals people read as spend. */
export function analyticsMoney(value: number | null | undefined, locale: string) {
  if (value === null || value === undefined || !Number.isFinite(value))
    return i18n.t('analytics.unavailable_value', { lng: locale });
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}
/** Short display (12.4K, 3.5B, $1.5K) for cards and axes; pair it with the exact value in a title. */
export function analyticsCompact(
  value: number | null | undefined,
  locale: string,
  currency = false
) {
  if (value === null || value === undefined || !Number.isFinite(value))
    return i18n.t('analytics.unavailable_value', { lng: locale });
  if (Math.abs(value) < 1000)
    return new Intl.NumberFormat(
      locale,
      currency
        ? { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }
        : { maximumFractionDigits: 1 }
    ).format(value);
  return new Intl.NumberFormat(locale, {
    notation: 'compact',
    maximumFractionDigits: 1,
    ...(currency ? { style: 'currency', currency: 'USD' } : {}),
  }).format(value);
}

/** Picked calendar days, both included: "Nov 3 – 30, 2026". */
export function analyticsDays({ from, to }: CustomDays, locale: string) {
  // The dates are already calendar days, so they are formatted without shifting zones.
  return new Intl.DateTimeFormat(locale, {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).formatRange(Date.parse(from), Date.parse(to));
}

/** Date and time in the page's zone (UTC unless given). */
export function analyticsTime(value: number, locale: string, zone = 'UTC') {
  return new Intl.DateTimeFormat(locale, {
    timeZone: zone,
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(value);
}

/** Date, time, and short zone abbreviation at `value` (unambiguous across DST fall-back). */
export function analyticsTimeWithZone(value: number, locale: string, zone = 'UTC') {
  return `${analyticsTime(value, locale, zone)} ${zoneName(zone, value, locale)}`;
}

export function analyticsShortTime(value: number, locale: string, daily: boolean, zone = 'UTC') {
  return new Intl.DateTimeFormat(
    locale,
    daily
      ? { timeZone: zone, month: 'short', day: 'numeric' }
      : { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
  ).format(value);
}
