/** Longest range one analytics query may cover, by bucket size. Shared by prox-usage and ProxUI. */
export const MAX_RANGE_DAYS = { hour: 31, day: 92 } as const;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Clocks can fall back inside the range, by up to two hours (Antarctica/Troll). */
export function withinRangeLimit(
  from: number,
  to: number,
  granularity: keyof typeof MAX_RANGE_DAYS
): boolean {
  return to - from <= MAX_RANGE_DAYS[granularity] * DAY + 2 * HOUR;
}
