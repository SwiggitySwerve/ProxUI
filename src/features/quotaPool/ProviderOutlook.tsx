import type { CSSProperties, ReactNode } from 'react';
import type { PoolDashboard, QuotaPool } from '@/domain/quotaPool/types';
import { DAY_MS } from '@/utils/time/durations';
import { RunsOut } from './AccountRow';
import { QuotaMeter } from './LimitValue';
import { outlook } from './model/outlook';
import { PoolProviderMark } from './PoolProviderMark';
import { poolProviderLabel, poolProviderStyle } from './providerPresentation';
import { useQuotaFormat } from './useQuotaFormat';
import v from './QuotaViews.module.scss';

/** One provider's line in the summary: what is left, when that runs out, and its track. */
export function ProviderOutlook({
  pool,
  dashboard,
  showSource,
  children,
}: {
  pool: QuotaPool;
  dashboard: PoolDashboard;
  showSource: boolean;
  children: ReactNode;
}) {
  const { t, number, day, duration, windowName } = useQuotaFormat();
  const { nowMs } = dashboard;
  const horizon = Math.max(dashboard.toMs, nowMs + 14 * DAY_MS);
  const { emptyAtMs, backAtMs } = outlook(pool, nowMs);
  const gap = emptyAtMs !== null && backAtMs !== null ? duration(backAtMs - emptyAtMs) : null;
  let when: string | null = null;
  if (emptyAtMs !== null && emptyAtMs <= nowMs)
    when =
      backAtMs === null ? null : t('quota_pool.back_in', { duration: duration(backAtMs - nowMs) });
  else if (emptyAtMs !== null)
    when = t(`quota_pool.outlook_in_${gap === null ? 'open' : 'gap'}`, {
      duration: duration(emptyAtMs - nowMs),
      gap: gap ?? '',
    });
  const noLimit = pool.forecastState === 'no-limit';
  return (
    <li className={v.briefRow} style={poolProviderStyle(pool.provider).style as CSSProperties}>
      <h3>
        <PoolProviderMark provider={pool.provider} />
        <span>
          {poolProviderLabel(t, pool.provider, pool.displayName)}
          {showSource && pool.sourceLabel && <small> · {pool.sourceLabel}</small>}
        </span>
      </h3>
      {noLimit ? (
        <p className={v.quiet}>
          {t('quota_pool.no_window_limit', { window: windowName(dashboard.window) })}
        </p>
      ) : (
        <>
          <p className={v.briefLeft}>
            {pool.remainingPoints !== null && pool.capacityPoints > 0 && (
              <QuotaMeter percent={(pool.remainingPoints / pool.capacityPoints) * 100} />
            )}
            <small>
              {pool.remainingPoints === null
                ? t('quota_pool.value_withheld')
                : `${number(Math.round(pool.remainingPoints))} ${t('quota_pool.of_capacity', { capacity: number(pool.capacityPoints) })}`}
              {` · ${number(pool.burnPointsPerHour)}/h`}
            </small>
          </p>
          <p className={v.briefRuns}>
            <strong>
              {emptyAtMs !== null ? (
                <>
                  {emptyAtMs > nowMs && `${t('quota_pool.runs_out')} `}
                  <RunsOut atMs={emptyAtMs} nowMs={nowMs} />
                </>
              ) : pool.forecastState === 'ready' || pool.projected.length > 0 ? (
                t('quota_pool.outlook_lasts', { date: day(horizon) })
              ) : (
                t('quota_pool.brief_unknown')
              )}
            </strong>
            {when && <small>{when}</small>}
          </p>
        </>
      )}
      {children}
    </li>
  );
}
