import type { CSSProperties } from 'react';
import type { PoolDashboard, QuotaPool } from '@/domain/quotaPool/types';
import type { ChartMode } from './chartGeometry';
import type { PoolTotalFacts } from './model/poolTotal';
import { poolKey } from './poolOrder';
import { TotalNotes, TotalValue } from './PoolTotal';
import { poolProviderLabel, poolProviderStyle } from './providerPresentation';
import { useQuotaFormat } from './useQuotaFormat';
import v from './QuotaViews.module.scss';

/** The total over the columns, with each pool's share of the capacity and what is left of it. */
export function CapacityStrip({
  pools,
  facts,
  dashboard,
  mode,
  onRefresh,
}: {
  pools: readonly QuotaPool[];
  facts: PoolTotalFacts;
  dashboard: PoolDashboard;
  mode: ChartMode;
  onRefresh?: () => void;
}) {
  const { t, number, percent, windowName } = useQuotaFormat();
  const shares = pools
    .filter((pool) => pool.capacityPoints > 0)
    .map((pool) => ({
      pool,
      name: poolProviderLabel(t, pool.provider, pool.displayName),
      left:
        pool.remainingPoints === null ? null : (pool.remainingPoints / pool.capacityPoints) * 100,
    }));
  return (
    <section className={`${v.card} ${v.strip}`} aria-label={t('quota_pool.all')}>
      <div className={v.stripRow}>
        <p className={v.figure}>
          <span className={v.stripLabel}>
            {mode === 'remaining'
              ? t('quota_pool.window_remaining', { window: windowName(dashboard.window) })
              : t('quota_pool.recorded_rate', {
                  rate: t(`quota_pool.${mode}`),
                  hours: dashboard.lookbackHours,
                })}
          </span>
          <TotalValue facts={facts} mode={mode} />
        </p>
        <div
          className={v.stack}
          role="img"
          aria-label={`${t('quota_pool.capacity_by_pool')}: ${shares
            .map(({ name, left }) => `${name} ${left === null ? '—' : percent(left)}`)
            .join(', ')}`}
        >
          {shares.map(({ pool, left }) => (
            <i
              key={poolKey(pool)}
              style={
                {
                  ...poolProviderStyle(pool.provider).style,
                  flexGrow: pool.capacityPoints,
                  '--left': `${left ?? 0}%`,
                } as CSSProperties
              }
            />
          ))}
        </div>
        {mode === 'remaining' && (
          <p className={v.stripLabel}>
            {number(facts.total?.series?.burnPointsPerHour ?? null)} {t('quota_pool.points_hour')}
          </p>
        )}
      </div>
      <TotalNotes facts={facts} dashboard={dashboard} mode={mode} onRefresh={onRefresh} />
    </section>
  );
}
