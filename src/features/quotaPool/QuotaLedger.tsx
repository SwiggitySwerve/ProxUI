import type { ReactNode } from 'react';
import { IconChevronDown, IconFilterAll } from '@/components/ui/icons';
import type { PoolDashboard } from '@/domain/quotaPool/types';
import type { ChartMode } from './chartGeometry';
import { RunsOut } from './AccountRow';
import { CombinedLanesChart } from './CombinedLanesChart';
import { Cell, QuotaMeter } from './LimitValue';
import { outlook } from './model/outlook';
import type { PoolTotalFacts } from './model/poolTotal';
import { usePoolMemory } from './pageMemory';
import { TotalValue } from './PoolTotal';
import { ResetPoints } from './ResetPoints';
import { useQuotaFormat } from './useQuotaFormat';
import styles from './QuotaPoolPage.module.scss';
import v from './QuotaViews.module.scss';

/** Every pool and account in one set of columns, under one heading row. */
export function QuotaLedger({
  dashboard,
  children,
}: {
  dashboard: Pick<PoolDashboard, 'window'>;
  children: ReactNode;
}) {
  const { t, windowName } = useQuotaFormat();
  return (
    <div className={`${v.card} ${v.ledger}`}>
      <div className={`${v.row} ${v.head}`} aria-hidden="true">
        <span>{t('quota_pool.account_column')}</span>
        <span>{t('quota_pool.account_remaining', { window: windowName(dashboard.window) })}</span>
        <span data-cell="points">{t('quota_pool.points_column')}</span>
        <span data-cell="burn">{t('quota_pool.burn_column')}</span>
        <span>{t('quota_pool.runs_out')}</span>
        <span>{t('quota_pool.next_reset')}</span>
        <span data-cell="after">{t('quota_pool.reset_points')}</span>
        <span>{t('quota_pool.other_limits')}</span>
        <span>{t('quota_pool.resets')}</span>
      </div>
      {children}
    </div>
  );
}

/** The pools added up, as the ledger's first row; it opens the chart that compares them. */
export function AllPoolsRow({
  facts,
  dashboard,
  mode,
  savedData,
}: {
  facts: PoolTotalFacts;
  dashboard: PoolDashboard;
  mode: ChartMode;
  savedData: boolean;
}) {
  const { t, number, moment, day } = useQuotaFormat();
  const [{ chartOpen: open }, change] = usePoolMemory('all');
  const series = facts.total?.series;
  const remaining = series?.remainingPoints ?? null;
  const ahead = series && series.projected.length > 0 ? outlook(series, dashboard.nowMs) : null;
  const next = ahead?.resets[0];
  const resetPoints = (bare: boolean) =>
    next && (
      <ResetPoints
        bare={bare}
        before={next.beforePoints}
        after={next.afterPoints}
        gain={next.gainPoints}
      />
    );
  return (
    <section className={v.pool} aria-labelledby="pool-all" data-layout="overview">
      <div className={`${v.row} ${v.poolRow}`}>
        <Cell name="account">
          <h2 id="pool-all">
            <button
              type="button"
              className={v.poolToggle}
              aria-expanded={open}
              aria-controls="pool-all-chart"
              onClick={() => change((current) => ({ chartOpen: !current.chartOpen }))}
            >
              <IconFilterAll size={18} aria-hidden="true" />
              <span className={v.poolName}>{t('quota_pool.all')}</span>
              <IconChevronDown className={v.chevron} size={16} aria-hidden="true" />
            </button>
          </h2>
        </Cell>
        <Cell name="left">
          {series && remaining !== null && series.capacityPoints > 0 ? (
            <QuotaMeter percent={(remaining / series.capacityPoints) * 100} />
          ) : (
            <span className={v.quiet}>
              <TotalValue facts={facts} mode="remaining" />
            </span>
          )}
        </Cell>
        <Cell name="points" label={t('quota_pool.points_column')}>
          {remaining !== null && number(Math.round(remaining))}
        </Cell>
        <Cell name="burn" label={t('quota_pool.burn_column')}>
          {number(series?.burnPointsPerHour ?? null)}
        </Cell>
        <Cell name="runs" label={t('quota_pool.runs_out')}>
          {ahead &&
            (ahead.emptyAtMs !== null ? (
              <RunsOut atMs={ahead.emptyAtMs} nowMs={dashboard.nowMs} />
            ) : (
              <span className={v.quiet}>
                {t('quota_pool.after_range', { date: day(dashboard.toMs) })}
              </span>
            ))}
        </Cell>
        <Cell name="reset" label={t('quota_pool.next_reset')}>
          {next && moment(next.atMs)}
          <small className={v.stepUnder}>{resetPoints(false)}</small>
        </Cell>
        <Cell name="after" label={t('quota_pool.reset_points')}>
          {resetPoints(true)}
        </Cell>
        <span className={v.poolEnd} />
      </div>
      <div id="pool-all-chart" className={v.chartWell} hidden={!open}>
        {open && (
          <div className={styles.combined}>
            <CombinedLanesChart
              key={`${mode}-${dashboard.fromMs}`}
              lanes={facts.lanes}
              totalSeries={series ?? undefined}
              dashboard={dashboard}
              mode={mode}
              savedData={savedData}
            />
          </div>
        )}
      </div>
    </section>
  );
}
