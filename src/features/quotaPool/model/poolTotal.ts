import type { CombinedPoolResult, PoolDashboard, QuotaPool } from '@/domain/quotaPool/types';
import { isBuiltInPoolProvider } from '@/domain/quotaPool/providers';
import type { LaneTrace } from '../combinedLanesModel';
import { poolKey } from '../poolOrder';

/** The shown pools added up by the server, and what holds that total back. */
export interface PoolTotalFacts {
  total: CombinedPoolResult | undefined;
  /** Each pool's trace, in the page's order. */
  lanes: LaneTrace[];
  accountCount: number;
  /** Accounts whose last reading stands in for a current one in the total. */
  estimated: number;
  missing: number;
  stale: number;
  /** Accounts counted at a fallback weight because their plan is unknown, and that weight. */
  unknownPlans: { count: number; points: number } | null;
}

export function poolTotal(
  pools: readonly QuotaPool[],
  dashboard: Pick<PoolDashboard, 'combined'>,
  provider: string
): PoolTotalFacts {
  const total = dashboard.combined?.[provider];
  const layers = pools.flatMap((pool) =>
    (total?.layers ?? [])
      .filter((layer) => poolKey(layer) === poolKey(pool))
      .map((layer) => ({
        ...layer,
        recorded: layer.recorded.length > 0 ? layer.recorded : pool.recorded,
        projected:
          layer.historyOnly || layer.projected.length > 0 ? layer.projected : pool.projected,
      }))
  );
  const accounts = pools.flatMap((pool) => pool.accounts);
  const count = (...status: (typeof accounts)[number]['status'][]) =>
    accounts.filter((account) => status.includes(account.status)).length;
  const unknown = pools
    .filter((pool) => !isBuiltInPoolProvider(pool.provider))
    .flatMap((pool) => pool.accounts)
    .filter((account) => !account.plan.known && !account.disabled && account.status !== 'no-limit');
  return {
    total,
    lanes: layers.length > 0 ? layers : [...pools],
    accountCount: accounts.length,
    // A total with estimated accounts is still shown; its note says so instead of "withheld".
    estimated:
      total?.series?.remainingPoints != null
        ? pools.reduce((sum, pool) => sum + (pool.estimatedCount ?? 0), 0)
        : 0,
    missing: count('error', 'missing-window'),
    stale: count('stale'),
    unknownPlans: unknown.length
      ? { count: unknown.length, points: unknown[0].plan.capacityPoints }
      : null,
  };
}
