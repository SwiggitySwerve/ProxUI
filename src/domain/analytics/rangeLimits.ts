/** Longest range one analytics query may cover, by bucket size. Shared by prox-usage and ProxUI. */
export const MAX_RANGE_DAYS = { hour: 31, day: 92 } as const;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Local days can hold one extra hour when clocks fall back inside the range. */
export function withinRangeLimit(
  from: number,
  to: number,
  granularity: keyof typeof MAX_RANGE_DAYS
): boolean {
  return to - from <= MAX_RANGE_DAYS[granularity] * DAY + HOUR;
}
