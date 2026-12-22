import type { CSSProperties } from 'react';
import type { PoolDashboard, QuotaPool } from '@/domain/quotaPool/types';
import { DAY_MS } from '@/utils/time/durations';
import { RunsOut } from './AccountRow';
import { QuotaMeter } from './LimitValue';
import { outlook } from './model/outlook';
import { isRetired } from './model/quotaBrief';
import { PoolProviderMark } from './PoolProviderMark';
import { poolKey } from './poolOrder';
import { poolProviderLabel, poolProviderStyle } from './providerPresentation';
import { useQuotaFormat } from './useQuotaFormat';
import styles from './QuotaPoolPage.module.scss';
import v from './QuotaViews.module.scss';

/** The total's forecast, provider by provider: when each runs out and for how long. */
export function ProviderOutlooks({
  pools,
  dashboard,
  showSource,
}: {
  pools: readonly QuotaPool[];
  dashboard: PoolDashboard;
  showSource: (pool: QuotaPool) => boolean;
}) {
  const { t, number, day, duration, windowName } = useQuotaFormat();
  const { nowMs } = dashboard;
  const horizon = Math.max(dashboard.toMs, nowMs + 14 * DAY_MS);
  return (
    <div className={v.outlooks}>
      <h3>{t('quota_pool.by_provider')}</h3>
      <ul>
        {pools
          .filter((pool) => !isRetired(pool))
          .map((pool) => {
            const { emptyAtMs, backAtMs } = outlook(pool, nowMs);
            const gap =
              emptyAtMs !== null && backAtMs !== null ? duration(backAtMs - emptyAtMs) : null;
            const noLimit = pool.forecastState === 'no-limit';
            const when =
              emptyAtMs === null
                ? null
                : emptyAtMs <= nowMs
                  ? backAtMs === null
                    ? null
                    : t('quota_pool.back_in', { duration: duration(backAtMs - nowMs) })
                  : gap === null
                    ? t('quota_pool.outlook_in_open', { duration: duration(emptyAtMs - nowMs) })
                    : t('quota_pool.outlook_in_gap', {
                        duration: duration(emptyAtMs - nowMs),
                        gap,
                      });
            return (
              <li
                key={poolKey(pool)}
                style={poolProviderStyle(pool.provider).style as CSSProperties}
              >
                <div>
                  <h4>
                    <PoolProviderMark provider={pool.provider} />
                    <span>
                      {poolProviderLabel(t, pool.provider, pool.displayName)}
                      {showSource(pool) && pool.sourceLabel && <small> · {pool.sourceLabel}</small>}
                    </span>
                    {!noLimit && pool.remainingPoints !== null && pool.capacityPoints > 0 && (
                      <QuotaMeter percent={(pool.remainingPoints / pool.capacityPoints) * 100} />
                    )}
                  </h4>
                  {noLimit ? (
                    <p className={v.quiet}>
                      {t('quota_pool.no_window_limit', { window: windowName(dashboard.window) })}
                    </p>
                  ) : (
                    <>
                      <p className={v.outlookLead}>
                        {emptyAtMs !== null ? (
                          <strong>
                            {emptyAtMs > nowMs && `${t('quota_pool.runs_out')} `}
                            <RunsOut atMs={emptyAtMs} nowMs={nowMs} />
                          </strong>
                        ) : (
                          <strong>
                            {pool.forecastState === 'ready' || pool.projected.length > 0
                              ? t('quota_pool.outlook_lasts', { date: day(horizon) })
                              : t('quota_pool.brief_unknown')}
                          </strong>
                        )}
                        {when && <small>{when}</small>}
                      </p>
                      <p className={v.outlookNow}>
                        {pool.remainingPoints === null ? (
                          t('quota_pool.value_withheld')
                        ) : (
                          <>
                            {number(Math.round(pool.remainingPoints))}{' '}
                            {t('quota_pool.of_capacity', { capacity: number(pool.capacityPoints) })}
                          </>
                        )}
                        {' · '}
                        <span className={styles.nowrap}>
                          {number(pool.burnPointsPerHour)} {t('quota_pool.points_hour')}
                        </span>
                      </p>
                    </>
                  )}
                </div>
              </li>
            );
          })}
      </ul>
    </div>
  );
}
