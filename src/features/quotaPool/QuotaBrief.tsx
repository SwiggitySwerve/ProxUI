import type { CSSProperties } from 'react';
import type { PoolDashboard } from '@/domain/quotaPool/types';
import type { ChartMode } from './chartGeometry';
import { DAY_MS } from '@/utils/time/durations';
import type { BriefEvent, QuotaBrief as Brief } from './model/quotaBrief';
import type { PoolTotalFacts } from './model/poolTotal';
import { TotalNotes, TotalValue } from './PoolTotal';
import { poolProviderLabel, poolProviderStyle } from './providerPresentation';
import { useQuotaFormat } from './useQuotaFormat';
import styles from './QuotaPoolPage.module.scss';
import v from './QuotaViews.module.scss';

/** Events listed; the charts show the rest of the range. */
const EVENTS_SHOWN = 6;

const SCENARIO = { 0: 'idle', 0.5: 'half', 1: 'same', 2: 'double' } as const;

/** The answer first: what runs out, when, for how long, and what happens next. */
export function QuotaBrief({
  brief,
  total,
  dashboard,
  mode,
  nameOf,
  onRefresh,
}: {
  brief: Brief;
  total: PoolTotalFacts;
  dashboard: PoolDashboard;
  mode: ChartMode;
  nameOf: (account: { email?: string; identifier?: string; label: string }) => string;
  /** Absent when a pool's own note already offers it. */
  onRefresh?: () => void;
}) {
  const { t, number, moment, day, duration, windowName, limitName } = useQuotaFormat();
  const { nowMs } = dashboard;
  const poolName = (event: { pool: BriefEvent['pool'] }) =>
    poolProviderLabel(t, event.pool.provider, event.pool.displayName);
  const [first] = brief.shortages;
  let headline: string;
  if (!first)
    headline = brief.forecast
      ? t('quota_pool.brief_lasts', {
          date: day(Math.max(dashboard.toMs, nowMs + 14 * DAY_MS)),
        })
      : t('quota_pool.brief_unknown');
  else {
    const names = {
      // The 5-hour view speaks for that quota alone: the same accounts may still have a week's.
      pool:
        dashboard.window === 'weekly'
          ? poolName(first)
          : t('quota_pool.brief_five_hour', { pool: poolName(first) }),
      // One unbroken date, however the sentence wraps.
      date: moment(first.emptyAtMs <= nowMs ? first.backAtMs : first.emptyAtMs).replace(
        / /g,
        '\u00a0'
      ),
      gap: first.backAtMs === null ? '' : duration(first.backAtMs - first.emptyAtMs),
    };
    const state = first.emptyAtMs <= nowMs ? 'empty' : 'runs_out';
    headline = t(`quota_pool.brief_${state}${first.backAtMs === null ? '_open' : ''}`, names);
  }
  const rate = mode === 'drain' ? 'drain' : 'burn';
  const rateValue =
    total.total?.series?.[rate === 'drain' ? 'drainPointsPerHour' : 'burnPointsPerHour'] ?? null;
  const nextReset = brief.events.find((event) => event.kind === 'resets');
  const { usable, held, expiring } = brief.resets;
  const text = (event: BriefEvent): { what: string; detail: string | null } => {
    const pool = poolName(event);
    switch (event.kind) {
      case 'runs-out':
        return {
          what: t('quota_pool.event_runs_out', { pool }),
          detail:
            event.backAtMs === null
              ? null
              : t('quota_pool.event_gap', { duration: duration(event.backAtMs - event.atMs) }),
        };
      case 'resets':
        return {
          what: t('quota_pool.event_resets', { pool }),
          detail: `+${number(event.gainPoints)}`,
        };
      case 'limit-back':
        return {
          what: t('quota_pool.event_limit_back', { pool, limit: limitName(event.limit) }),
          detail: nameOf(event.account),
        };
      case 'resets-expire':
        return {
          what: t('quota_pool.event_resets_expire', { pool }),
          detail: t('quota_pool.event_unused', { n: event.count }),
        };
    }
  };
  return (
    <section className={`${v.card} ${v.brief}`} aria-label={t('quota_pool.brief_label')}>
      <div className={v.briefLead}>
        <h2 data-calm={!first || undefined}>{headline}</h2>
        {brief.forecast && (
          <p className={v.basis}>
            {t(`quota_pool.brief_basis.${SCENARIO[dashboard.multiplier]}`, {
              hours: dashboard.lookbackHours,
            })}
          </p>
        )}
        <dl className={v.briefFacts}>
          <div>
            <dt>{t('quota_pool.window_remaining', { window: windowName(dashboard.window) })}</dt>
            <dd>
              <TotalValue facts={total} mode="remaining" />
            </dd>
          </div>
          <div>
            <dt>
              {t('quota_pool.recorded_rate', {
                rate: t(`quota_pool.${rate}`),
                hours: dashboard.lookbackHours,
              })}
            </dt>
            <dd>
              <strong>
                {number(rateValue)} <small>{t('quota_pool.points_hour')}</small>
              </strong>
              {mode !== 'remaining' && <small>{t(`quota_pool.${rate}_definition`)}</small>}
            </dd>
          </div>
          <div>
            <dt>{t('quota_pool.next_reset')}</dt>
            <dd>
              <strong>{nextReset ? moment(nextReset.atMs) : '—'}</strong>
              {nextReset?.kind === 'resets' && (
                <small>
                  {poolName(nextReset)} +{number(nextReset.gainPoints)}
                </small>
              )}
            </dd>
          </div>
          <div>
            <dt>{t('quota_pool.resets')}</dt>
            <dd>
              <strong>
                {held > 0
                  ? t('quota_pool.reset_usable_part', { usable })
                  : t('quota_pool.reset_none')}
              </strong>
              {expiring ? (
                <small>{t('quota_pool.resets_next_expiry', { date: moment(expiring.atMs) })}</small>
              ) : (
                held > usable && <small>{t('quota_pool.reset_held_part', { count: held })}</small>
              )}
            </dd>
          </div>
        </dl>
        <TotalNotes facts={total} dashboard={dashboard} mode="remaining" onRefresh={onRefresh} />
      </div>
      <div className={v.coming}>
        <h3>{t('quota_pool.coming_up')}</h3>
        {brief.events.length === 0 ? (
          <p className={v.quiet}>{t('quota_pool.coming_up_empty')}</p>
        ) : (
          <ol>
            {brief.events.slice(0, EVENTS_SHOWN).map((event) => {
              const { what, detail } = text(event);
              return (
                <li
                  key={`${event.kind}-${event.pool.instanceId}-${event.pool.provider}-${event.atMs}-${event.kind === 'limit-back' ? `${event.account.id}-${event.limit.id}` : ''}`}
                  data-kind={event.kind}
                  style={poolProviderStyle(event.pool.provider).style as CSSProperties}
                >
                  <time dateTime={new Date(event.atMs).toISOString()}>{moment(event.atMs)}</time>
                  <i aria-hidden="true" />
                  <p>
                    <span>{what}</span>
                    {detail && <small className={styles.nowrap}>{detail}</small>}
                  </p>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </section>
  );
}
