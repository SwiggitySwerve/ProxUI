/** Limit percentages always carry one decimal, so a column of them lines up. */
export const formatPoolPercent = (value: number, locale: string) =>
  `${new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value)}%`;

export const formatPoolNumber = (value: number | null, locale: string) =>
  value === null ? '—' : new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value);

// Shared visual warning treatment for full and compact account layouts.
export const isLowQuota = (remainingPercent: number | null) =>
  remainingPercent !== null && remainingPercent < 20;

/** Accounts of one provider across every source that holds a pool for it. */
export const providerAccountCount = (
  pools: readonly { provider: string; accountCount: number }[],
  provider: string
) => pools.reduce((sum, pool) => (pool.provider === provider ? sum + pool.accountCount : sum), 0);

/** Axis label: the day, or on hourly axes the hour, with the day at midnight. */
export const formatPoolTick = (value: number, locale: string, hourly: boolean) =>
  hourly && new Date(value).getHours() !== 0
    ? new Intl.DateTimeFormat(locale, { hour: 'numeric' }).format(value)
    : new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(value);

const DAY_FORMAT = { month: 'short', day: 'numeric' } as const;
const MOMENT_FORMAT = { ...DAY_FORMAT, hour: 'numeric', minute: '2-digit' } as const;

export const formatPoolDate = (value: number | null, locale: string, short = false) =>
  formatDateParts(value, locale, short ? DAY_FORMAT : { ...MOMENT_FORMAT, timeZoneName: 'short' });

/** A date and time for tables and charts, whose page already says the timezone elsewhere. */
export const formatPoolMoment = (value: number | null, locale: string) =>
  formatDateParts(value, locale, MOMENT_FORMAT);

/** "40h" or "2d 10h": how long something lasts, to the hour (minutes under one hour). */
export const formatPoolDuration = (ms: number, locale: string) => {
  const unit = (value: number, name: 'day' | 'hour' | 'minute') =>
    new Intl.NumberFormat(locale, { style: 'unit', unit: name, unitDisplay: 'narrow' }).format(
      value
    );
  const hours = Math.round(ms / 3_600_000);
  if (hours < 1) return unit(Math.max(1, Math.round(ms / 60_000)), 'minute');
  if (hours < 48) return unit(hours, 'hour');
  const rest = hours % 24;
  return `${unit(Math.floor(hours / 24), 'day')}${rest ? `\u00a0${unit(rest, 'hour')}` : ''}`;
};

function formatDateParts(
  value: number | null,
  locale: string,
  options: Intl.DateTimeFormatOptions
): string {
  if (value === null) return '—';
  const parts = new Intl.DateTimeFormat(locale, options).formatToParts(value);
  // Wrap between date and time, never orphan the day period or timezone.
  let timeStarted = false;
  return parts
    .map((part) => {
      if (part.type === 'hour') timeStarted = true;
      return timeStarted ? part.value.replace(/\s/gu, '\u00a0') : part.value;
    })
    .join('');
}
