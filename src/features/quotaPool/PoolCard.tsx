import type { ReactNode } from 'react';
import {
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconCircleHalf,
  IconClock,
  IconHistory,
  IconInbox,
  IconInfo,
  IconTimer,
} from '@/components/ui/icons';
import type { PoolDashboard, QuotaPool } from '@/domain/quotaPool/types';
import { profileWindowId } from '@/domain/quotaWindows/normalized';
import { DAY_MS } from '@/utils/time/durations';
import { AccountDetails } from './AccountDetails';
import { AccountRow, RunsOut } from './AccountRow';
import { metricField, type ChartMode } from './chartGeometry';
import { Cell, QuotaMeter } from './LimitValue';
import { countedLimit } from './model/countedLimit';
import { poolChip, type PoolChipIcon } from './model/poolChip';
import { outlook } from './model/outlook';
import { isRetired } from './model/quotaBrief';
import type { QuotaLayout } from './model/viewState';
import { PoolChart } from './PoolChart';
import { PoolProviderMark } from './PoolProviderMark';
import { PoolSignIn } from './PoolSignIn';
import { poolProviderLabel, poolProviderStyle } from './providerPresentation';
import { ResetPoints } from './ResetPoints';
import { RosterTools } from './RosterTools';
import { LaneChart } from './Timeline';
import { usePoolRoster } from './usePoolRoster';
import { usePoolSignIn } from './usePoolSignIn';
import { useQuotaFormat } from './useQuotaFormat';
import styles from './QuotaPoolPage.module.scss';
import v from './QuotaViews.module.scss';

const CHIP_ICONS: Record<PoolChipIcon, typeof IconCheck> = {
  check: IconCheck,
  partial: IconCircleHalf,
  stale: IconClock,
  saved: IconHistory,
  collecting: IconTimer,
  info: IconInfo,
  retired: IconInbox,
};

/** One pool in the shown layout: its figures, its chart and its accounts. */
export function PoolCard({
  pool,
  dashboard,
  layout = 'overview',
  mode,
  reveal,
  savedData = false,
  showSource = false,
  axis = false,
  chartOpen = true,
  onToggleChart,
  move,
  onRefresh = () => {},
  onRefreshAll,
}: {
  pool: QuotaPool;
  dashboard: PoolDashboard;
  layout?: QuotaLayout;
  mode: ChartMode;
  reveal: boolean;
  savedData?: boolean;
  /** Names the source, when another pool shown holds the same provider. */
  showSource?: boolean;
  /** Timeline: this lane carries the dates. */
  axis?: boolean;
  /** Overview: whether the pool's row shows its chart. */
  chartOpen?: boolean;
  onToggleChart?: () => void;
  /** Reorder controls; a missing direction (first or last pool) is not drawn. */
  move?: { up?: () => void; down?: () => void };
  onRefresh?: (accountId?: string) => void;
  /** The page's one "Refresh now", when this pool's note is the page's only one. */
  onRefreshAll?: () => void;
}) {
  const { t, locale, number, percent, moment, day, windowName } = useQuotaFormat();
  const id = `pool-${pool.instanceId ?? 'legacy'}-${pool.provider}`;
  const signIn = usePoolSignIn(pool);
  const [roster, listRef] = usePoolRoster(pool, reveal, locale);
  const windowLabel = windowName(dashboard.window);
  const label = poolProviderLabel(t, pool.provider, pool.displayName);
  const profile = dashboard.poolProfiles?.find(
    (entry) => entry.instanceId === pool.instanceId && entry.provider === pool.provider
  );
  const unmapped = profile !== undefined && profileWindowId(profile, dashboard.window) === null;
  const noLimitLabel = unmapped
    ? `${windowLabel} · ${t('provider_catalog.pool_profile_none')}`
    : t('quota_pool.no_window_limit', { window: windowLabel });
  // Every account disabled: the source is retired (ProxUI #129) and the pool shows history only.
  // Nothing is missing, so it has no warning, total or forecast.
  const retired = isRetired(pool);
  const noLimit = pool.forecastState === 'no-limit';
  const countedId = countedLimit(pool, dashboard);

  // A word in the number's place, so a missing total never passes for a value.
  const missingWord = (value: number | null) =>
    retired
      ? t('quota_pool.value_retired')
      : noLimit
        ? noLimitLabel
        : value === null
          ? t('quota_pool.value_withheld')
          : null;
  const word = (text: string) => <span className={v.quiet}>{text}</span>;
  const share =
    pool.remainingPoints === null || pool.capacityPoints <= 0
      ? null
      : (pool.remainingPoints / pool.capacityPoints) * 100;
  const capacity = t('quota_pool.of_capacity', { capacity: number(pool.capacityPoints) });
  // Not reached before the server's forecast horizon (server/quota/domain.ts projects to the later
  // of the range end and 14 days out), whatever the chart shows.
  const horizon = Math.max(dashboard.toMs, dashboard.nowMs + 14 * DAY_MS);
  const runsOut = retired ? null : pool.poolEmptyAtMs !== null ? (
    <RunsOut atMs={pool.poolEmptyAtMs} nowMs={dashboard.nowMs} />
  ) : pool.forecastState === 'ready' ? (
    word(t('quota_pool.after_range', { date: day(horizon) }))
  ) : null;
  const emptyNow = pool.poolEmptyAtMs !== null && pool.poolEmptyAtMs <= dashboard.nowMs;
  const none = (
    <span className={v.quiet}>
      <span aria-hidden="true">—</span>
      <span className={styles.srOnly}>{t('quota_pool.forecast_unavailable')}</span>
    </span>
  );
  const step = outlook(pool, dashboard.nowMs).resets.find(
    (reset) => reset.atMs === pool.nextResetAtMs
  );
  const resetPoints = (bare: boolean) => (
    <ResetPoints
      bare={bare}
      before={step?.beforePoints}
      after={step?.afterPoints}
      gain={pool.nextResetGainPoints}
    />
  );
  const nextReset = pool.nextResetAtMs !== null && (
    <>
      <span className={styles.nowrap}>{moment(pool.nextResetAtMs)}</span>
      <small className={v.stepUnder}>{resetPoints(false)}</small>
    </>
  );

  const chip = poolChip(pool.forecastState, savedData, retired);
  const ChipIcon = CHIP_ICONS[chip.icon];
  // Ready is the normal state and says nothing; anything else is named beside the pool.
  const badge = chip.state !== 'ready' && (
    <span
      className={styles.badge}
      data-state={chip.state}
      data-chip-icon={chip.icon}
      data-tone={chip.tone}
    >
      <ChipIcon size={13} aria-hidden="true" />
      {retired
        ? t('quota_pool.history_only')
        : savedData
          ? t('quota_pool.saved_forecast')
          : t(`quota_pool.state.${pool.forecastState}`)}
    </span>
  );
  // A total with estimated accounts is still shown; the note says so instead of "withheld".
  const estimated = pool.remainingPoints !== null ? (pool.estimatedCount ?? 0) : 0;
  const affected = roster.affected.length;
  const counts = { count: affected, total: pool.accountCount };
  const note = retired
    ? t('quota_pool.state_note.retired')
    : unmapped
      ? noLimitLabel
      : estimated > 0
        ? t('quota_pool.estimated_count', { count: estimated, total: pool.accountCount })
        : affected > 0
          ? t(
              pool.forecastState === 'partial'
                ? 'quota_pool.unavailable_count'
                : 'quota_pool.stale_count',
              counts
            )
          : t(`quota_pool.state_note.${pool.forecastState}`, { window: windowLabel });
  const onlyAffected = roster.filter === 'affected';
  const banner = pool.forecastState !== 'ready' && (
    <div
      className={styles.stateNote}
      role="status"
      data-state={retired ? 'retired' : pool.forecastState}
    >
      <span>{note}</span>
      {(affected > 0 || (onRefreshAll && !retired && !noLimit)) && (
        <span className={v.noteActions}>
          {affected > 0 && (
            // Once the list is filtered, the same button puts every account back.
            <button
              type="button"
              className={styles.noteAction}
              onClick={onlyAffected ? () => roster.setFilter(null) : roster.showAffected}
            >
              {t(onlyAffected ? 'quota_pool.show_all_accounts' : 'quota_pool.show_affected')}
            </button>
          )}
          {onRefreshAll && !retired && !noLimit && (
            <button type="button" className={styles.noteAction} onClick={onRefreshAll}>
              {t('quota_pool.refresh_now')}
            </button>
          )}
        </span>
      )}
    </div>
  );

  const moveButton = (direction: 'up' | 'down') => {
    const action = move?.[direction];
    if (!action) return null;
    // Side by side, the pools run left to right (and top to bottom on a phone).
    const text = t(
      `quota_pool.${layout === 'columns' ? (direction === 'up' ? 'move_earlier' : 'move_later') : `move_${direction}`}`,
      { pool: label }
    );
    const Icon =
      layout === 'columns' ? IconChevronLeft : direction === 'up' ? IconArrowUp : IconArrowDown;
    return (
      <button
        type="button"
        className={v.iconButton}
        onClick={action}
        aria-label={text}
        title={text}
        data-direction={direction}
      >
        <Icon size={16} aria-hidden="true" />
      </button>
    );
  };
  const moves = (move?.up || move?.down) && (
    <span className={v.moves}>
      {moveButton('up')}
      {moveButton('down')}
    </span>
  );
  const title = (
    <>
      <PoolProviderMark provider={pool.provider} />
      <span className={v.poolName}>
        {label}
        {showSource && pool.sourceLabel && <small> · {pool.sourceLabel}</small>}
      </span>
    </>
  );
  // No limit in this window means nothing to chart; the note already says so.
  const chart = !noLimit && (
    <PoolChart
      key={`${mode}-${dashboard.fromMs}`}
      pool={pool}
      dashboard={dashboard}
      mode={mode}
      savedData={savedData}
      compact={layout === 'columns'}
    />
  );
  const metric = pool[metricField[mode]];
  const metricWord = missingWord(metric);
  const metricLabel =
    mode === 'remaining'
      ? t('quota_pool.window_remaining', { window: windowLabel })
      : t('quota_pool.recorded_rate', {
          rate: t(`quota_pool.${mode}`),
          hours: dashboard.lookbackHours,
        });

  let header: ReactNode;
  if (layout === 'overview')
    header = (
      <>
        <div className={`${v.row} ${v.poolRow}`}>
          <Cell name="account">
            <h2 id={id}>
              {noLimit || !onToggleChart ? (
                <span className={v.poolToggle}>{title}</span>
              ) : (
                <button
                  type="button"
                  className={v.poolToggle}
                  aria-expanded={chartOpen}
                  aria-controls={`${id}-chart`}
                  onClick={onToggleChart}
                >
                  {title}
                  <IconChevronDown className={v.chevron} size={16} aria-hidden="true" />
                </button>
              )}
            </h2>
          </Cell>
          <Cell name="left" label={t('quota_pool.window_remaining', { window: windowLabel })}>
            {missingWord(pool.remainingPoints) !== null || share === null ? (
              word(missingWord(pool.remainingPoints) ?? '—')
            ) : (
              <QuotaMeter percent={share} />
            )}
          </Cell>
          <Cell name="points" label={t('quota_pool.points_column')}>
            {!retired && !noLimit && pool.remainingPoints !== null && (
              <>
                {number(Math.round(pool.remainingPoints))}
                <span className={styles.srOnly}> {capacity}</span>
              </>
            )}
          </Cell>
          <Cell name="burn" label={t('quota_pool.burn_column')}>
            {!retired && !noLimit && number(pool.burnPointsPerHour)}
          </Cell>
          <Cell name="runs" label={t('quota_pool.runs_out')}>
            {runsOut ?? none}
          </Cell>
          <Cell name="reset" label={t('quota_pool.next_reset')}>
            {nextReset || none}
          </Cell>
          <Cell name="after" label={t('quota_pool.reset_points')}>
            {resetPoints(true)}
          </Cell>
          <span className={v.poolEnd}>
            {badge}
            {moves}
          </span>
        </div>
        {banner && <div className={v.inset}>{banner}</div>}
        <div id={`${id}-chart`} className={v.chartWell} hidden={!chartOpen || noLimit}>
          {chartOpen && chart}
        </div>
      </>
    );
  else if (layout === 'timeline')
    header = (
      <div className={v.lane}>
        <div className={`${v.gutter} ${v.laneHead}`}>
          <h2 id={id}>
            {title}
            {badge}
            {moves}
          </h2>
          <LaneFigure value={metricWord === null ? number(metric) : null} word={metricWord}>
            {mode === 'remaining'
              ? `${capacity} · ${number(pool.burnPointsPerHour)}/h`
              : `${t('quota_pool.points_hour')} · ${number(pool.remainingPoints)} ${capacity}`}
          </LaneFigure>
          {runsOut && (
            <p className={v.laneFact}>
              {!emptyNow && t('quota_pool.runs_out')} {runsOut}
            </p>
          )}
          {banner}
        </div>
        {!noLimit && (
          <LaneChart
            trace={pool}
            title={`${label} · ${metricLabel}`}
            height={axis ? 150 : 128}
            axis={axis}
            savedData={savedData}
            historyOnly={retired}
          />
        )}
      </div>
    );
  else
    header = (
      <div className={v.columnHead}>
        <h2 id={id}>
          {title}
          <small>{t('quota_pool.account_count', { count: pool.accountCount })}</small>
          {badge}
          {moves}
        </h2>
        <p className={styles.metricLabel}>{metricLabel}</p>
        <LaneFigure
          value={
            metricWord !== null
              ? null
              : mode === 'remaining' && share !== null
                ? percent(share)
                : number(metric)
          }
          word={metricWord}
        >
          {mode === 'remaining'
            ? `${number(pool.remainingPoints)} ${capacity}`
            : t('quota_pool.points_hour')}
        </LaneFigure>
        {banner}
        {chart}
        {!retired && !noLimit && (
          <dl className={v.facts}>
            <div>
              <dt>{t('quota_pool.burn_last', { hours: dashboard.lookbackHours })}</dt>
              <dd>
                {number(pool.burnPointsPerHour)} <small>{t('quota_pool.points_hour')}</small>
              </dd>
            </div>
            {mode === 'drain' ? (
              <div>
                <dt>{t('quota_pool.account_remaining', { window: windowLabel })}</dt>
                <dd>
                  {number(pool.remainingPoints)} <small>{capacity}</small>
                </dd>
              </div>
            ) : null}
            <div>
              <dt>{t('quota_pool.runs_out')}</dt>
              <dd>{runsOut ?? none}</dd>
            </div>
            <div>
              <dt>{t('quota_pool.next_reset')}</dt>
              <dd>{nextReset || none}</dd>
            </div>
          </dl>
        )}
      </div>
    );

  return (
    <article
      className={v.pool}
      style={poolProviderStyle(pool.provider).style}
      aria-labelledby={id}
      data-layout={layout}
      data-forecast-state={pool.forecastState}
      data-saved={savedData || undefined}
    >
      {header}
      <section
        ref={listRef}
        className={v.accounts}
        aria-label={`${label} · ${t('quota_pool.accounts')}`}
      >
        <RosterTools roster={roster} />
        {roster.total === 0
          ? pool.forecastState !== 'no-accounts' && (
              <p className={styles.stateNote}>{t('quota_pool.state_note.no-accounts')}</p>
            )
          : roster.listed.length === 0 && (
              <p className={styles.stateNote} role="status">
                {t('quota_pool.no_account_matches')}
              </p>
            )}
        {roster.shown.map((account) => {
          const name = roster.nameOf(account);
          const expired = signIn.expired.has(account.id);
          const { start } = signIn;
          return (
            <AccountRow
              key={account.id}
              account={account}
              dashboard={dashboard}
              layout={layout}
              name={name}
              countedId={countedId}
              noLimitLabel={noLimitLabel}
              expired={expired}
              open={roster.isOpen(account.id)}
              onToggle={(open) => roster.setOpen(account.id, open)}
            >
              <AccountDetails
                account={account}
                pool={pool}
                dashboard={dashboard}
                name={name}
                countedId={countedId}
                expired={expired}
                onSignIn={start && (() => start(account.id))}
                onRefresh={onRefresh}
              />
            </AccountRow>
          );
        })}
        {roster.shown.length < roster.listed.length && (
          <button type="button" className={v.showMore} onClick={roster.showAll}>
            {t('quota_pool.show_more_accounts', {
              count: roster.listed.length - roster.shown.length,
            })}
          </button>
        )}
      </section>
      {signIn.active && <PoolSignIn {...signIn.active} />}
    </article>
  );
}

/** A lane's or column's figure: the number, or the word that stands in for it. */
function LaneFigure({
  value,
  word,
  children,
}: {
  value: string | null;
  word: string | null;
  children: ReactNode;
}) {
  return (
    <p className={v.figure}>
      {value !== null ? (
        <>
          <strong>{value}</strong> <small>{children}</small>
        </>
      ) : (
        <strong data-word="">{word}</strong>
      )}
    </p>
  );
}
