import type { PoolDashboard, QuotaPool } from '@/domain/quotaPool/types';
import { isBuiltInPoolProvider } from '@/domain/quotaPool/providers';
import { poolWindowId } from '@/domain/quotaWindows/lanes';
import { profileWindowId } from '@/domain/quotaWindows/normalized';
import { isLowQuota } from '../presentation';

/** The limit whose balance feeds the pool's total in the shown window, if the provider has one. */
export function countedLimit(
  pool: Pick<QuotaPool, 'provider' | 'instanceId'>,
  dashboard: Pick<PoolDashboard, 'window' | 'poolProfiles'>
): string | null | undefined {
  if (isBuiltInPoolProvider(pool.provider)) return poolWindowId(pool.provider, dashboard.window);
  const profile = dashboard.poolProfiles?.find(
    (entry) => entry.instanceId === pool.instanceId && entry.provider === pool.provider
  );
  return profile && profileWindowId(profile, dashboard.window);
}

/** What the accounts tables on one page share, so their columns start at the same x in every card. */
export interface AccountRails {
  /** The most limit columns any card has. */
  columns: number;
  /** The most columns of any card that need a status slot (a Low mark or "Unavailable"). */
  slots: number;
  /** Some card marks its counted limit Low, so every card's counted column reserves the slot. */
  countedLow: boolean;
}

export function accountRails(
  pools: readonly QuotaPool[],
  dashboard: Pick<PoolDashboard, 'window' | 'poolProfiles'>
): AccountRails {
  const cards = pools.map((pool) => {
    const counted = countedLimit(pool, dashboard);
    const windows = pool.accounts.flatMap((account) => account.windows);
    return {
      columns: new Set(windows.map((limit) => limit.id)).size,
      slotted: new Set(
        windows
          .filter((limit) => limit.remainingPercent === null || isLowQuota(limit.remainingPercent))
          .map((limit) => limit.id)
      ),
      counted,
      hasCounted: windows.some((limit) => limit.id === counted),
      countedLow: windows.some(
        (limit) => limit.id === counted && isLowQuota(limit.remainingPercent)
      ),
    };
  });
  const countedLow = cards.some((card) => card.countedLow);
  return {
    columns: Math.max(1, ...cards.map((card) => card.columns)),
    slots: Math.max(
      0,
      ...cards.map(
        (card) =>
          card.slotted.size +
          (countedLow && card.hasCounted && !card.slotted.has(card.counted!) ? 1 : 0)
      )
    ),
    countedLow,
  };
}
