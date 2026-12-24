/** Whether two reset times are one cycle: providers round them, by up to a minute. */
export function sameResetCycle(a: number, b: number): boolean {
  return Math.abs(a - b) <= 60_000;
}

export function sumKnown(values: (number | null)[]): number | null {
  return values.some((value) => value === null)
    ? null
    : values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
}

type Balance = { remainingPercent: number | null };

/** For a single reading, distinguish an explicit missing five-hour window from incomplete data. */
export function fiveHourWindowPresent(
  weekly: Balance | undefined,
  fiveHour: Balance | undefined
): boolean | undefined {
  if (!weekly || weekly.remainingPercent === null || !fiveHour) return undefined;
  return fiveHour.remainingPercent !== null;
}

/**
 * Accounts whose newest successful reading has a weekly balance and an explicit missing five-hour
 * one. The collector writes both lanes from the same response, so equal timestamps mean the
 * provider answered with an account-wide weekly window and no five-hour window. A failed poll
 * writes no sample, and a reading with no weekly balance proves nothing.
 */
export function weeklyOnlyAccountIds(
  samples: readonly {
    accountId: string;
    window: string;
    observedAtMs: number;
    remainingPercent: number | null;
  }[],
  nowMs = Infinity
): Set<string> {
  const newest = new Map<string, { observedAtMs: number; remainingPercent: number | null }>();
  for (const sample of samples) {
    if (sample.observedAtMs > nowMs) continue;
    const key = `${sample.accountId}\0${sample.window}`;
    const held = newest.get(key);
    if (!held || sample.observedAtMs > held.observedAtMs) newest.set(key, sample);
  }
  const ids = new Set<string>();
  for (const [key, weekly] of newest) {
    const [accountId, window] = key.split('\0');
    if (window !== 'weekly') continue;
    const fiveHour = newest.get(`${accountId}\0five-hour`);
    if (
      fiveHour?.observedAtMs === weekly.observedAtMs &&
      fiveHourWindowPresent(weekly, fiveHour) === false
    )
      ids.add(accountId);
  }
  return ids;
}

/**
 * The window's samples in range, plus each account's latest one from before `fromMs` when it has
 * none in range: an account whose polls have failed for longer than the chart range (e.g. it
 * needs re-auth) keeps its last reading as a stand-in instead of turning the pool unknown.
 */
export function withEarlierLatest<
  T extends { accountId: string; window: string; observedAtMs: number },
>(inRange: readonly T[], latest: readonly T[], fromMs: number, window: string): T[] {
  const present = new Set(inRange.map((sample) => sample.accountId));
  return [
    ...latest.filter(
      (sample) =>
        sample.window === window && sample.observedAtMs < fromMs && !present.has(sample.accountId)
    ),
    ...inRange,
  ];
}
