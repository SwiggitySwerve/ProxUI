import type { ReactNode } from 'react';
import { IconAlertTriangle, IconChevronDown, IconClock } from '@/components/ui/icons';
import type {
  AccountQuotaWindow,
  AccountResets,
  PoolAccount,
  PoolDashboard,
} from '@/domain/quotaPool/types';
import { DAY_MS } from '@/utils/time/durations';
import { Cell, LimitValue, QuotaBar, QuotaMeter } from './LimitValue';
import { accountPoints, otherLimits } from './model/accountView';
import type { QuotaLayout } from './model/viewState';
import { ResetPoints } from './ResetPoints';
import { isSpent } from './resetAccounts';
import { AccountSlopeLine } from './Timeline';
import { useQuotaFormat } from './useQuotaFormat';
import styles from './QuotaPoolPage.module.scss';
import v from './QuotaViews.module.scss';

/** Limits listed in a row; the opened row lists them all. */
const LIMITS_SHOWN = 2;

/** When something runs out, marked within a day; what is already empty has no moment to give. */
export function RunsOut({ atMs, nowMs }: { atMs: number; nowMs: number }) {
  const { t, moment } = useQuotaFormat();
  return (
    <span data-soon={atMs - nowMs < DAY_MS || undefined}>
      {atMs <= nowMs ? t('quota_pool.empty_now') : moment(atMs)}
    </span>
  );
}

/** What can be used now, over what is held when that is more. */
function ManualResets({ resets, spent }: { resets: AccountResets | null; spent: boolean }) {
  const { t } = useQuotaFormat();
  if (!resets)
    return (
      <span className={v.quiet}>
        <span aria-hidden="true">—</span>
        <span className={styles.srOnly}>{t('quota_pool.not_reported')}</span>
      </span>
    );
  if (spent) return <span className={v.quiet}>{t('quota_pool.reset_requested')}</span>;
  if (resets.available === 0) return <span className={v.quiet}>{t('quota_pool.reset_none')}</span>;
  return (
    <>
      <span className={resets.usable > 0 ? undefined : v.quiet}>
        {t('quota_pool.reset_usable_part', { usable: resets.usable })}
      </span>
      {resets.available > resets.usable && (
        <small>{t('quota_pool.reset_held_part', { count: resets.available })}</small>
      )}
    </>
  );
}

/** Why an account's figures are missing or old; an account that reads normally shows nothing. */
function AccountState({
  account,
  expired,
  windowLabel,
}: {
  account: PoolAccount;
  expired: boolean;
  windowLabel: string;
}) {
  const { t, moment } = useQuotaFormat();
  if (account.status === 'stale' || expired) {
    const Icon = account.status === 'stale' ? IconClock : IconAlertTriangle;
    return (
      <small className={v.state} data-tone="warning">
        <Icon size={13} aria-hidden="true" />
        <span>
          {t(
            account.status === 'stale'
              ? 'quota_pool.account_status.stale'
              : 'quota_pool.signin_expired'
          )}
          {' · '}
          {t('quota_pool.observed')}{' '}
          <span className={styles.nowrap}>{moment(account.observedAtMs)}</span>
        </span>
      </small>
    );
  }
  if (account.status === 'error' || account.status === 'missing-window')
    return (
      <small className={v.state} data-tone="warning">
        <IconAlertTriangle size={13} aria-hidden="true" />
        {t('quota_pool.window_unavailable', { window: windowLabel })}
      </small>
    );
  if (account.status === 'disabled')
    return <small className={v.state}>{t('quota_pool.account_status.disabled')}</small>;
  return null;
}

/** Under a Timeline account's name: another limit that blocks it, else the resets it can use. */
function AccountNote({
  account,
  limits,
  spent,
  nowMs,
}: {
  account: PoolAccount;
  limits: readonly AccountQuotaWindow[];
  spent: boolean;
  nowMs: number;
}) {
  const { t, limitName } = useQuotaFormat();
  if (account.disabled) return null;
  const blocked = limits.find(
    (limit) => limit.remainingPercent === 0 && (limit.resetAtMs === null || limit.resetAtMs > nowMs)
  );
  if (blocked)
    return (
      <small className={v.state} data-tone="warning">
        {t('quota_pool.limit_used_up', { limit: limitName(blocked) })}
      </small>
    );
  const usable = !spent && account.resets ? account.resets.usable : 0;
  return usable > 0 ? (
    <small className={v.state}>
      {t('quota_pool.resets')} · {t('quota_pool.reset_usable_part', { usable })}
    </small>
  ) : null;
}

/** One account: its row in the shown layout, opening to the same details in each. */
export function AccountRow({
  account,
  dashboard,
  layout,
  name,
  countedId,
  noLimitLabel,
  expired,
  open,
  onToggle,
  children,
}: {
  account: PoolAccount;
  dashboard: PoolDashboard;
  layout: QuotaLayout;
  name: string;
  countedId: string | null | undefined;
  noLimitLabel: string;
  expired: boolean;
  open: boolean;
  onToggle: (open: boolean) => void;
  /** The opened row's details. */
  children: ReactNode;
}) {
  const { t, number, moment, duration, windowName, limitName } = useQuotaFormat();
  const windowLabel = windowName(dashboard.window);
  const spent = isSpent(account);
  const limits = otherLimits(account, countedId);
  const percent = account.remainingPercent;
  const points = accountPoints(account);
  const plan = account.plan.known
    ? (account.plan.label ?? t('quota_pool.plan_column'))
    : t('quota_pool.account_plan_unknown', { points: number(account.plan.capacityPoints) });

  const left = (meter: boolean) =>
    account.status === 'no-limit' ? (
      <span className={v.quiet}>{noLimitLabel}</span>
    ) : percent === null ? (
      <span className={v.quiet}>{t('quota_pool.value_unavailable')}</span>
    ) : meter ? (
      <QuotaMeter percent={percent} />
    ) : (
      <LimitValue percent={percent} />
    );
  const runsOut =
    account.status !== 'ok' ? (
      <span className={v.quiet}>
        <span aria-hidden="true">—</span>
        <span className={styles.srOnly}>{t('quota_pool.forecast_unavailable')}</span>
      </span>
    ) : account.emptyAtMs !== null ? (
      <RunsOut atMs={account.emptyAtMs} nowMs={dashboard.nowMs} />
    ) : (
      <span className={v.quiet}>{t('quota_pool.not_before_reset')}</span>
    );
  const limitList = limits.length ? (
    <span className={v.limitList}>
      {limits.slice(0, LIMITS_SHOWN).map((limit) => (
        <span key={limit.id}>
          <span className={v.limitLabel} title={limitName(limit)}>
            {limitName(limit)}
          </span>{' '}
          {limit.remainingPercent === null ? (
            <span className={v.quiet}>{t('quota_pool.value_unavailable')}</span>
          ) : (
            <LimitValue percent={limit.remainingPercent} />
          )}
          {limit.remainingPercent === 0 &&
            limit.resetAtMs !== null &&
            limit.resetAtMs > dashboard.nowMs && (
              <small>
                {t('quota_pool.back_in', { duration: duration(limit.resetAtMs - dashboard.nowMs) })}
              </small>
            )}
        </span>
      ))}
      {limits.length > LIMITS_SHOWN && (
        <small>{t('quota_pool.more_limits', { n: limits.length - LIMITS_SHOWN })}</small>
      )}
    </span>
  ) : (
    <span className={v.quiet}>{t('quota_pool.reset_none')}</span>
  );
  const resetPoints = (bare: boolean) => (
    <ResetPoints bare={bare} before={account.resetFromPoints} after={account.plan.capacityPoints} />
  );
  const identity = (
    <>
      <IconChevronDown className={v.disclosure} size={16} aria-hidden="true" />
      <span className={v.identity}>
        <span className={v.accountName}>{name}</span> <small>{plan}</small>
        {layout === 'timeline' && (
          <AccountNote account={account} limits={limits} spent={spent} nowMs={dashboard.nowMs} />
        )}
        <AccountState account={account} expired={expired} windowLabel={windowLabel} />
      </span>
    </>
  );

  return (
    <details
      className={v.account}
      data-status={account.status}
      data-signin-expired={expired || undefined}
      open={open}
      onToggle={(event) => onToggle(event.currentTarget.open)}
    >
      <summary aria-expanded={open} className={v.row}>
        {layout === 'overview' && (
          <>
            <Cell name="account">{identity}</Cell>
            <Cell name="left" label={t('quota_pool.account_remaining', { window: windowLabel })}>
              {left(true)}
            </Cell>
            <Cell name="points" label={t('quota_pool.points_column')}>
              {number(points === null ? null : Math.round(points))}
            </Cell>
            <Cell name="burn" label={t('quota_pool.burn_column')}>
              {number(account.burnPointsPerHour)}
            </Cell>
            <Cell name="runs" label={t('quota_pool.runs_out')}>
              {runsOut}
            </Cell>
            <Cell name="reset" label={t('quota_pool.next_reset')}>
              {moment(account.resetAtMs)}
              <small className={v.stepUnder}>{resetPoints(false)}</small>
            </Cell>
            <Cell name="after" label={t('quota_pool.reset_points')}>
              {resetPoints(true)}
            </Cell>
            <Cell name="limits" label={t('quota_pool.other_limits')}>
              {limitList}
            </Cell>
            <Cell name="manual" label={t('quota_pool.resets')}>
              <ManualResets resets={account.resets} spent={spent} />
            </Cell>
          </>
        )}
        {layout === 'timeline' && (
          <>
            <span className={v.gutter}>
              {identity}
              {left(false)}
            </span>
            <AccountSlopeLine account={account} />
          </>
        )}
        {layout === 'columns' && (
          <>
            <span className={v.gutter}>
              {identity}
              {left(false)}
            </span>
            {percent !== null && <QuotaBar percent={percent} />}
            <span className={v.accountFoot}>
              <span>{limits.length > 0 && limitList}</span>
              {account.resets && account.resets.available > 0 && (
                <span>
                  <span className={v.quiet}>{t('quota_pool.resets')}</span>{' '}
                  <ManualResets resets={account.resets} spent={spent} />
                </span>
              )}
            </span>
          </>
        )}
      </summary>
      {open && children}
    </details>
  );
}
