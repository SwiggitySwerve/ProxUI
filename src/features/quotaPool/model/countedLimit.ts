import type { PoolDashboard, QuotaPool } from '@/domain/quotaPool/types';
import { isBuiltInPoolProvider } from '@/domain/quotaPool/providers';
import { poolWindowId } from '@/domain/quotaWindows/lanes';
import { profileWindowId } from '@/domain/quotaWindows/normalized';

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
