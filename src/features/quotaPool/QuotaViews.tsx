import { useState } from 'react';
import type { PoolDashboard, QuotaPool } from '@/domain/quotaPool/types';
import { CapacityStrip } from './CapacityStrip';
import type { ChartMode } from './chartGeometry';
import { poolTotal } from './model/poolTotal';
import { isRetired, quotaBrief } from './model/quotaBrief';
import type { QuotaLayout } from './model/viewState';
import { PoolCard } from './PoolCard';
import { movePool, poolKey } from './poolOrder';
import { TotalNotes, TotalValue } from './PoolTotal';
import { QuotaBrief } from './QuotaBrief';
import { AllPoolsRow, QuotaLedger } from './QuotaLedger';
import { LaneChart, TimelineView } from './Timeline';
import { isSpent } from './resetAccounts';
import { useQuotaFormat } from './useQuotaFormat';
import v from './QuotaViews.module.scss';

/** The shown pools in the chosen layout. Each layout draws the same pools, accounts and total. */
export function QuotaViews({
  layout,
  pools,
  dashboard,
  provider,
  mode,
  reveal,
  savedData,
  onRefresh,
  onRefreshAll,
  onReorder,
}: {
  layout: QuotaLayout;
  pools: QuotaPool[];
  dashboard: PoolDashboard;
  /** The provider filter, which names the server's total. */
  provider: string;
  mode: ChartMode;
  reveal: boolean;
  savedData: boolean;
  onRefresh: (accountId?: string) => void;
  onRefreshAll: () => void;
  /** Absent while a filter hides pools: an order needs all of them. */
  onReorder?: (order: string[]) => void;
}) {
  const { t, number, windowName } = useQuotaFormat();
  // Charts the reader opened or closed; the rest follow the headline.
  const [charts, setCharts] = useState<Record<string, boolean>>({});
  const facts = poolTotal(pools, dashboard, provider);
  const single = pools.length === 1;
  // One pool's own note already says what its total's would.
  const totalRefresh = single ? undefined : onRefreshAll;
  const brief = quotaBrief(pools, dashboard, isSpent);
  const lead = brief.shortages[0]?.pool ?? pools.find((pool) => !isRetired(pool)) ?? pools[0];
  const showSource = (pool: QuotaPool) =>
    pools.some((other) => other !== pool && other.provider === pool.provider);
  const cards = pools.map((pool, index) => {
    const key = poolKey(pool);
    const chartOpen = charts[key] ?? pool === lead;
    return (
      <PoolCard
        key={key}
        pool={pool}
        dashboard={dashboard}
        layout={layout}
        mode={mode}
        reveal={reveal}
        savedData={savedData}
        showSource={showSource(pool)}
        axis={single}
        chartOpen={chartOpen}
        onToggleChart={() => setCharts((current) => ({ ...current, [key]: !chartOpen }))}
        onRefresh={onRefresh}
        onRefreshAll={single ? onRefreshAll : undefined}
        move={
          onReorder && !single
            ? {
                up: index > 0 ? () => onReorder(movePool(pools, key, -1)) : undefined,
                down:
                  index < pools.length - 1 ? () => onReorder(movePool(pools, key, 1)) : undefined,
              }
            : undefined
        }
      />
    );
  });

  if (layout === 'timeline') {
    const { total } = facts;
    return (
      <>
        <TimelineView
          pools={pools}
          total={single ? null : total?.series}
          dashboard={dashboard}
          mode={mode}
          label={t('quota_pool.layout_timeline')}
        >
          {!single && (
            <section className={v.pool} data-layout="timeline" aria-labelledby="pool-all">
              <div className={v.lane}>
                <div className={`${v.gutter} ${v.laneHead}`}>
                  <h2 id="pool-all">{t('quota_pool.all')}</h2>
                  <p className={v.figure}>
                    <TotalValue facts={facts} mode={mode} />
                  </p>
                  {mode === 'remaining' && (
                    <p className={v.laneFact}>
                      {number(total?.series?.burnPointsPerHour ?? null)}{' '}
                      {t('quota_pool.points_hour')}
                    </p>
                  )}
                  <TotalNotes
                    facts={facts}
                    dashboard={dashboard}
                    mode={mode}
                    onRefresh={totalRefresh}
                  />
                </div>
                <LaneChart
                  trace={
                    total?.series ?? {
                      ...pools[0],
                      recorded: [],
                      projected: [],
                      resets: [],
                    }
                  }
                  title={`${t('quota_pool.all')} · ${t('quota_pool.window_remaining', {
                    window: windowName(dashboard.window),
                  })}`}
                  height={150}
                  axis
                  savedData={savedData}
                />
              </div>
            </section>
          )}
          {cards}
        </TimelineView>
        {mode === 'remaining' && <p className={v.key}>{t('quota_pool.timeline_key')}</p>}
      </>
    );
  }
  if (layout === 'columns')
    return (
      <>
        {!single && (
          <CapacityStrip
            pools={pools}
            facts={facts}
            dashboard={dashboard}
            mode={mode}
            onRefresh={totalRefresh}
          />
        )}
        <div className={v.columns}>{cards}</div>
      </>
    );
  return (
    <>
      <QuotaBrief
        brief={brief}
        pools={pools}
        showSource={showSource}
        total={facts}
        dashboard={dashboard}
        mode={mode}
        nameOf={(account) =>
          reveal && account.email ? account.email : (account.identifier ?? account.label)
        }
        onRefresh={totalRefresh}
      />
      <QuotaLedger dashboard={dashboard}>
        {!single && (
          <AllPoolsRow facts={facts} dashboard={dashboard} mode={mode} savedData={savedData} />
        )}
        {cards}
      </QuotaLedger>
    </>
  );
}
