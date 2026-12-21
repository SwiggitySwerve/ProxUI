import { useTranslation } from 'react-i18next';
import type { PoolDashboard } from '@/domain/quotaPool/types';
import { metricField, type ChartMode } from './chartGeometry';
import type { PoolTotalFacts } from './model/poolTotal';
import { formatPoolNumber } from './presentation';
import styles from './QuotaPoolPage.module.scss';

/** The total for the shown measure, or a word saying why there is none. */
export function TotalValue({ facts, mode }: { facts: PoolTotalFacts; mode: ChartMode }) {
  const { t, i18n } = useTranslation();
  const { total } = facts;
  const value = total?.series ? total.series[metricField[mode]] : null;
  if (value === null)
    return (
      // Sources that may share accounts aren't summed; missing data withholds the total.
      <strong>
        <span className={styles.unavailableValue}>
          {t(
            total?.unavailableReason === 'ambiguous-sources'
              ? 'quota_pool.value_not_summed'
              : 'quota_pool.value_withheld'
          )}
        </span>
      </strong>
    );
  return (
    <strong>
      {formatPoolNumber(value, i18n.language)}
      <small>
        {' '}
        {mode !== 'remaining'
          ? t('quota_pool.points_hour')
          : t('quota_pool.of_capacity', {
              capacity: formatPoolNumber(total!.series!.capacityPoints, i18n.language),
            })}
      </small>
    </strong>
  );
}

/** Why the total is withheld or estimated, with the page's one "Refresh now". */
export function TotalNotes({
  facts,
  dashboard,
  mode,
  onRefresh,
}: {
  facts: PoolTotalFacts;
  dashboard: Pick<PoolDashboard, 'window'>;
  mode: ChartMode;
  onRefresh?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { total, estimated, missing, stale, accountCount, unknownPlans } = facts;
  const series = total?.series;
  const headline = series ? series[metricField[mode]] : null;
  const state = series?.forecastState;
  const note =
    estimated > 0
      ? t('quota_pool.estimated_count', { count: estimated, total: accountCount })
      : state === 'partial' && missing
        ? t('quota_pool.unavailable_count', { count: missing, total: accountCount })
        : state === 'stale' && stale
          ? t('quota_pool.stale_count', { count: stale, total: accountCount })
          : t(`quota_pool.state_note.${state}`, {
              window: t(`quota_pool.${dashboard.window === 'weekly' ? 'weekly' : 'five_hour'}`),
            });
  return (
    <>
      {series && unknownPlans && (
        <p className={styles.stateNote}>
          {t('quota_pool.account_count', { count: unknownPlans.count })} ·{' '}
          {t('quota_pool.account_plan_unknown', {
            points: formatPoolNumber(unknownPlans.points, i18n.language),
          })}
        </p>
      )}
      {(headline === null || estimated > 0) && series && state !== 'ready' && (
        <p className={styles.stateNote} role="status" data-state={state}>
          <span>{note}</span>
          {onRefresh && (state === 'partial' || state === 'stale') && (
            <button type="button" className={styles.noteAction} onClick={onRefresh}>
              {t('quota_pool.refresh_now')}
            </button>
          )}
        </p>
      )}
      {!series && (
        <p className={styles.stateNote} role="status">
          {t(
            total?.unavailableReason === 'ambiguous-sources'
              ? 'quota_pool.total_ambiguous'
              : 'quota_pool.total_unavailable'
          )}
        </p>
      )}
    </>
  );
}
