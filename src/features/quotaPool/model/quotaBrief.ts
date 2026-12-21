import type {
  AccountQuotaWindow,
  PoolAccount,
  PoolDashboard,
  QuotaPool,
} from '@/domain/quotaPool/types';
import { countedLimit } from './countedLimit';

/** A pool the forecast says will be empty, and when its next reset ends that. */
export interface PoolShortage {
  pool: QuotaPool;
  emptyAtMs: number;
  /** The first reset after it empties; null when none is scheduled in the range shown. */
  backAtMs: number | null;
}

export type BriefEvent = { atMs: number; pool: QuotaPool } & (
  | { kind: 'runs-out'; backAtMs: number | null }
  | { kind: 'resets'; gainPoints: number }
  | { kind: 'limit-back'; account: PoolAccount; limit: AccountQuotaWindow }
  /** `count` manual resets lapse unused at this moment. */
  | { kind: 'resets-expire'; count: number }
);

export interface QuotaBrief {
  /** Soonest first. */
  shortages: PoolShortage[];
  /** At least one pool has a forecast, so "nothing runs out" is a finding and not a gap. */
  forecast: boolean;
  /** What happens next, soonest first. */
  events: BriefEvent[];
  resets: {
    usable: number;
    held: number;
    /** The soonest expiry still ahead, and how many resets lapse then. */
    expiring: { atMs: number; count: number } | null;
  };
}

/** Every account disabled: the source is no longer read, so it has a history but no future. */
export const isRetired = (pool: Pick<QuotaPool, 'accounts'>) =>
  pool.accounts.length > 0 && pool.accounts.every((account) => account.disabled);

/** The page's headline facts, read from the server's forecast; nothing here predicts anything. */
export function quotaBrief(
  pools: readonly QuotaPool[],
  dashboard: Pick<PoolDashboard, 'nowMs' | 'window' | 'poolProfiles'>,
  /** Resets this browser has already asked the provider to use. */
  spent: (account: PoolAccount) => boolean = () => false
): QuotaBrief {
  const { nowMs } = dashboard;
  const live = pools.filter((pool) => !isRetired(pool));
  const shortages = live
    .flatMap((pool): PoolShortage[] => {
      const emptyAtMs = pool.poolEmptyAtMs;
      if (emptyAtMs === null) return [];
      const back = pool.resets.find((reset) => reset.atMs > emptyAtMs && reset.gainPoints > 0);
      return [{ pool, emptyAtMs, backAtMs: back?.atMs ?? null }];
    })
    .sort((a, b) => a.emptyAtMs - b.emptyAtMs);

  const events: BriefEvent[] = shortages.map(({ pool, emptyAtMs, backAtMs }) => ({
    kind: 'runs-out',
    atMs: emptyAtMs,
    pool,
    backAtMs,
  }));
  const expiring = new Map<number, number>();
  let usable = 0;
  let held = 0;
  for (const pool of live) {
    for (const reset of pool.resets)
      if (reset.gainPoints > 0)
        events.push({ kind: 'resets', atMs: reset.atMs, pool, gainPoints: reset.gainPoints });
    const counted = countedLimit(pool, dashboard);
    const lapses = new Map<number, number>();
    for (const account of pool.accounts) {
      if (account.disabled) continue;
      // The counted limit's reset is the pool's own; a used-up limit beside it blocks the account.
      for (const limit of account.windows)
        if (limit.id !== counted && limit.remainingPercent === 0 && limit.resetAtMs !== null)
          events.push({ kind: 'limit-back', atMs: limit.resetAtMs, pool, account, limit });
      if (!account.resets || spent(account)) continue;
      usable += account.resets.usable;
      held += account.resets.available;
      for (const atMs of account.resets.expiries ?? [])
        if (atMs > nowMs) {
          lapses.set(atMs, (lapses.get(atMs) ?? 0) + 1);
          expiring.set(atMs, (expiring.get(atMs) ?? 0) + 1);
        }
    }
    for (const [atMs, count] of lapses) events.push({ kind: 'resets-expire', atMs, pool, count });
  }
  const nextExpiry = expiring.size ? Math.min(...expiring.keys()) : null;
  return {
    shortages,
    forecast: live.some((pool) => pool.forecastState === 'ready'),
    events: events.filter((event) => event.atMs > nowMs).sort((a, b) => a.atMs - b.atMs),
    resets: {
      usable,
      held,
      expiring:
        nextExpiry === null ? null : { atMs: nextExpiry, count: expiring.get(nextExpiry) ?? 0 },
    },
  };
}
