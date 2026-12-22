import type { CSSProperties, ReactNode } from 'react';
import type { PoolAccount, PoolDashboard, QuotaPool } from '@/domain/quotaPool/types';
import type { BriefEvent } from './model/quotaBrief';
import { isRetired } from './model/quotaBrief';
import { PoolProviderMark } from './PoolProviderMark';
import { poolKey } from './poolOrder';
import { poolProviderLabel, poolProviderStyle } from './providerPresentation';
import { ResetPoints } from './ResetPoints';
import { useQuotaFormat } from './useQuotaFormat';
import v from './QuotaViews.module.scss';

/** Events per lane; the charts show the rest of the range. */
const EVENTS_SHOWN = 5;

/** What happens next, a lane per pool: its events in order, the line red while it is empty. */
export function EventLanes({
  events,
  pools,
  dashboard,
  showSource,
  nameOf,
}: {
  /** Every pool's events, soonest first. */
  events: readonly BriefEvent[];
  /** The shown pools, in the page's order. */
  pools: readonly QuotaPool[];
  dashboard: Pick<PoolDashboard, 'nowMs'>;
  showSource: (pool: QuotaPool) => boolean;
  nameOf: (account: PoolAccount) => string;
}) {
  const { t, number, moment, duration, limitName } = useQuotaFormat();
  const { nowMs } = dashboard;
  const alone = pools.length === 1;
  const text = (event: BriefEvent): [what: string, detail: ReactNode] => {
    switch (event.kind) {
      case 'runs-out':
        return [
          t('quota_pool.event_runs_out'),
          event.backAtMs !== null &&
            t('quota_pool.event_gap', { duration: duration(event.backAtMs - event.atMs) }),
        ];
      case 'resets':
        return [
          t('quota_pool.event_resets'),
          <ResetPoints
            key="points"
            before={event.beforePoints}
            after={event.afterPoints}
            gain={event.gainPoints}
          />,
        ];
      case 'limit-back':
        return [
          t('quota_pool.event_limit_back', { limit: limitName(event.limit) }),
          nameOf(event.account),
        ];
      case 'resets-expire':
        return [
          t('quota_pool.event_resets_expire'),
          t('quota_pool.event_unused', { n: event.count }),
        ];
    }
  };
  const lanes = pools
    .filter((pool) => !isRetired(pool))
    .map((pool) => {
      let empty = pool.poolEmptyAtMs !== null && pool.poolEmptyAtMs <= nowMs;
      return {
        pool,
        emptyNow: empty,
        events: events
          .filter((event) => event.pool === pool)
          .slice(0, EVENTS_SHOWN)
          .map((event) => {
            if (event.kind === 'runs-out') empty = true;
            if (event.kind === 'resets') empty = false;
            return { event, empty };
          }),
      };
    });
  return (
    <div className={v.coming}>
      <h3>{t('quota_pool.coming_up')}</h3>
      {lanes.every((lane) => lane.events.length === 0) ? (
        <p className={v.quiet}>{t('quota_pool.coming_up_empty')}</p>
      ) : (
        <div className={v.eventLanes}>
          {lanes.map(({ pool, emptyNow, events: laneEvents }) => (
            <section
              key={poolKey(pool)}
              className={v.eventLane}
              style={poolProviderStyle(pool.provider).style as CSSProperties}
            >
              {!alone && (
                <h4>
                  <PoolProviderMark provider={pool.provider} />
                  <span>
                    {poolProviderLabel(t, pool.provider, pool.displayName)}
                    {showSource(pool) && pool.sourceLabel && <small> · {pool.sourceLabel}</small>}
                  </span>
                </h4>
              )}
              <ol>
                <li data-kind="now" data-empty={emptyNow || undefined}>
                  <i aria-hidden="true" />
                  <time dateTime={new Date(nowMs).toISOString()}>{t('quota_pool.now')}</time>
                  <span>
                    {emptyNow
                      ? t('quota_pool.empty_short')
                      : pool.remainingPoints === null
                        ? '—'
                        : `${number(Math.round(pool.remainingPoints))} ${t('quota_pool.points')}`}
                  </span>
                </li>
                {laneEvents.map(({ event, empty }) => {
                  const [what, detail] = text(event);
                  return (
                    <li
                      key={`${event.kind}-${event.atMs}-${event.kind === 'limit-back' ? `${event.account.id}-${event.limit.id}` : ''}`}
                      data-kind={event.kind}
                      data-empty={empty || undefined}
                    >
                      <i aria-hidden="true" />
                      <time dateTime={new Date(event.atMs).toISOString()}>
                        {moment(event.atMs)}
                      </time>
                      <span>{what}</span>
                      {detail && <small>{detail}</small>}
                    </li>
                  );
                })}
              </ol>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
