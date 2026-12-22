import type { PoolDashboard, QuotaPool } from '@/domain/quotaPool/types';
import type { ChartMode } from './chartGeometry';
import { DAY_MS } from '@/utils/time/durations';
import { EventLanes } from './EventLanes';
import { outlook } from './model/outlook';
import type { QuotaBrief as Brief } from './model/quotaBrief';
import type { PoolTotalFacts } from './model/poolTotal';
import { TotalNotes, TotalValue } from './PoolTotal';
import { ProviderOutlooks } from './ProviderOutlooks';
import { poolProviderLabel } from './providerPresentation';
import { ResetPoints } from './ResetPoints';
import { useQuotaFormat } from './useQuotaFormat';
import v from './QuotaViews.module.scss';

const SCENARIO = { 0: 'idle', 0.5: 'half', 1: 'same', 2: 'double' } as const;

/** The answer first: how long all usage lasts, then each provider alone, then what happens next. */
export function QuotaBrief({
  brief,
  pools,
  showSource,
  total,
  dashboard,
  mode,
  nameOf,
  onRefresh,
}: {
  brief: Brief;
  /** The shown pools, in the page's order. */
  pools: readonly QuotaPool[];
  showSource: (pool: QuotaPool) => boolean;
  total: PoolTotalFacts;
  dashboard: PoolDashboard;
  mode: ChartMode;
  nameOf: (account: { email?: string; identifier?: string; label: string }) => string;
  /** Absent when a pool's own note already offers it. */
  onRefresh?: () => void;
}) {
  const { t, number, moment, day, duration, windowName } = useQuotaFormat();
  const { nowMs } = dashboard;
  const single = pools.length === 1 ? pools[0] : null;
  const poolName = (event: { pool: QuotaPool }) =>
    poolProviderLabel(t, event.pool.provider, event.pool.displayName);
  const nameWindow = (name: string) =>
    // The 5-hour view speaks for that quota alone: the same accounts may still have a week's.
    dashboard.window === 'weekly' ? name : t('quota_pool.brief_five_hour', { pool: name });
  // One unbroken date, however the sentence wraps.
  const when = (atMs: number | null) => moment(atMs).replace(/ /g, '\u00a0');
  const series = total.total?.series;
  const ahead = series && series.projected.length > 0 ? outlook(series, nowMs) : null;
  // Past the horizon a rate says little, and a date without its year would mislead.
  const horizon = Math.max(dashboard.toMs, nowMs + 14 * DAY_MS);
  const atRate = series?.rateEmptyAtMs ?? null;
  const scope = single
    ? nameWindow(poolName({ pool: single }))
    : t(`quota_pool.brief_all${dashboard.window === 'weekly' ? '' : '_five_hour'}`);
  const [first] = brief.shortages;
  let headline: string;
  let second: string | null = null;
  if (ahead && series?.rateEmptyAtMs !== undefined) {
    if (ahead.emptyAtMs !== null && ahead.emptyAtMs <= nowMs)
      headline = t(`quota_pool.brief_empty${ahead.backAtMs === null ? '_open' : ''}`, {
        pool: scope,
        date: when(ahead.backAtMs),
      });
    else if (atRate === null) headline = t('quota_pool.brief_total_idle', { scope });
    else if (atRate > horizon)
      headline = t('quota_pool.brief_total_past', { scope, date: day(horizon) });
    else {
      headline = t('quota_pool.brief_total', { scope, date: when(atRate) });
      second =
        ahead.emptyAtMs === null
          ? t('quota_pool.brief_resets_past', { date: day(dashboard.toMs) })
          : ahead.emptyAtMs - atRate < 60_000
            ? t('quota_pool.brief_resets_late')
            : t('quota_pool.brief_resets_until', { date: when(ahead.emptyAtMs) });
    }
  } else if (!first)
    headline = brief.forecast
      ? t('quota_pool.brief_lasts', { date: day(horizon) })
      : t('quota_pool.brief_unknown');
  else {
    const state = first.emptyAtMs <= nowMs ? 'empty' : 'runs_out';
    headline = t(`quota_pool.brief_${state}${first.backAtMs === null ? '_open' : ''}`, {
      pool: nameWindow(poolName(first)),
      date: when(first.emptyAtMs <= nowMs ? first.backAtMs : first.emptyAtMs),
      gap: first.backAtMs === null ? '' : duration(first.backAtMs - first.emptyAtMs),
    });
  }
  const rate = mode === 'drain' ? 'drain' : 'burn';
  const rateValue =
    total.total?.series?.[rate === 'drain' ? 'drainPointsPerHour' : 'burnPointsPerHour'] ?? null;
  // The total's own next reset, or the soonest of the pools' where they can't be added up.
  const poolReset = brief.events.find((event) => event.kind === 'resets');
  const nextReset = ahead?.resets[0] ?? (poolReset?.kind === 'resets' ? poolReset : undefined);
  const resetPools = brief.events
    .filter((event) => event.kind === 'resets' && event.atMs === nextReset?.atMs)
    .map(poolName)
    .join(' + ');
  const { usable, held, expiring } = brief.resets;
  return (
    <section
      className={`${v.card} ${v.brief}`}
      data-single={single ? '' : undefined}
      aria-label={t('quota_pool.brief_label')}
    >
      <div className={v.briefLead}>
        <h2>
          {headline} {second && <span>{second}</span>}
        </h2>
        {brief.forecast && (
          <p className={v.basis}>
            {t(`quota_pool.brief_basis.${SCENARIO[dashboard.multiplier]}`, {
              hours: dashboard.lookbackHours,
            })}{' '}
            {second && !single && t('quota_pool.brief_method')}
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
          {ahead && atRate !== null && (
            <>
              <div>
                <dt>{t('quota_pool.runs_out_no_resets')}</dt>
                <dd>
                  <strong>
                    {atRate > horizon
                      ? t('quota_pool.after_range', { date: day(horizon) })
                      : moment(atRate)}
                  </strong>
                  {atRate <= horizon && (
                    <small>
                      {t('quota_pool.outlook_in', { duration: duration(atRate - nowMs) })}
                    </small>
                  )}
                </dd>
              </div>
              <div>
                <dt>{t('quota_pool.runs_out_with_resets')}</dt>
                <dd>
                  <strong>
                    {ahead.emptyAtMs === null
                      ? t('quota_pool.after_range', { date: day(dashboard.toMs) })
                      : moment(ahead.emptyAtMs)}
                  </strong>
                  {ahead.emptyAtMs !== null && (
                    <small>
                      {t(`quota_pool.outlook_in_${ahead.backAtMs === null ? 'open' : 'gap'}`, {
                        duration: duration(ahead.emptyAtMs - nowMs),
                        gap:
                          ahead.backAtMs === null ? '' : duration(ahead.backAtMs - ahead.emptyAtMs),
                      })}
                    </small>
                  )}
                </dd>
              </div>
            </>
          )}
          <div>
            <dt>
              {t('quota_pool.next_reset')}
              {resetPools && !single && ` · ${resetPools}`}
            </dt>
            <dd>
              <strong>{nextReset ? moment(nextReset.atMs) : '—'}</strong>
              {nextReset && (
                <small>
                  {ahead && !single && `${t('quota_pool.all')}: `}
                  <ResetPoints
                    before={nextReset.beforePoints}
                    after={nextReset.afterPoints}
                    gain={nextReset.gainPoints}
                  />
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
      {!single && <ProviderOutlooks pools={pools} dashboard={dashboard} showSource={showSource} />}
      <EventLanes
        events={brief.events}
        pools={pools}
        dashboard={dashboard}
        showSource={showSource}
        nameOf={nameOf}
      />
    </section>
  );
}
