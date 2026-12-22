import { useSyncExternalStore } from 'react';
import { Link } from 'react-router-dom';
import { IconAlertTriangle } from '@/components/ui/icons';
import { Fact, FactSection } from '@/components/ui/FactPanel';
import { BillingFacts } from '@/components/ui/FactPanel/BillingFacts';
import { billingFacts } from '@/domain/accountBilling';
import type { PoolAccount, PoolDashboard, QuotaPool } from '@/domain/quotaPool/types';
import { oauthPath } from '@/features/oauth/oauthPath';
import { LimitValue, QuotaBar } from './LimitValue';
import { limitBlocks } from './model/accountView';
import { PoolAccountResets } from './PoolAccountResets';
import { useQuotaFormat } from './useQuotaFormat';
import styles from './QuotaPoolPage.module.scss';
import v from './QuotaViews.module.scss';

/** This page says only "from start date" beside each estimate; one caveat under it carries the rest. */
const ESTIMATE_BASIS_OVERRIDES = { billing_estimate_basis: 'billing_estimate_from_start' };

/** At 900px and below Manual resets come before Billing. */
const STACKED_FACTS = '(max-width: 900px)';
function useMedia(query: string) {
  return useSyncExternalStore(
    (notify) => {
      const list = window.matchMedia(query);
      list.addEventListener('change', notify);
      return () => list.removeEventListener('change', notify);
    },
    () => window.matchMedia(query).matches,
    () => false
  );
}

/** Everything an account's row has no room for; every layout opens the same details. */
export function AccountDetails({
  account,
  pool,
  dashboard,
  name,
  countedId,
  expired,
  onSignIn,
  onRefresh,
}: {
  account: PoolAccount;
  pool: QuotaPool;
  dashboard: PoolDashboard;
  name: string;
  countedId: string | null | undefined;
  expired: boolean;
  /** Null sends the reader to the OAuth page instead. */
  onSignIn: (() => void) | null;
  onRefresh: (accountId?: string) => void;
}) {
  const { t, number, date, day, windowName, limitName } = useQuotaFormat();
  const stacked = useMedia(STACKED_FACTS);
  const windowLabel = windowName(dashboard.window);
  const limits = limitBlocks(account, countedId);
  const estimatedRenewal = billingFacts(account.billing ?? null, dashboard.nowMs).some(
    (fact) => fact.state === 'estimated' && fact.labelKey === 'billing_renews'
  );
  const resets = (pool.provider === 'claude' || pool.provider === 'codex') && (
    <PoolAccountResets
      key="resets"
      account={account}
      name={name}
      provider={pool.provider}
      instanceId={pool.instanceId}
      onRefresh={onRefresh}
    />
  );
  return (
    <div className={styles.accountFacts}>
      {expired && (
        <p className={styles.stateNote} data-state="stale" role="status">
          {t('quota_pool.signin_expired_detail')}
          {onSignIn ? (
            <button type="button" className={styles.noteAction} onClick={onSignIn}>
              {t('quota_pool.signin_again')}
            </button>
          ) : (
            <Link className={styles.noteAction} to={oauthPath(pool.instanceId ?? '')}>
              {t('quota_pool.signin_again')}
            </Link>
          )}
        </p>
      )}
      {limits.length > 0 && (
        <ul className={v.limits} aria-label={t('quota_pool.limits')}>
          {limits.map(({ id, limit }) =>
            limit === null ? (
              <li key={id} data-limit-id={id} data-missing="true">
                <span className={v.limitName}>{t('quota_pool.five_hour')}</span>
                <span className={v.quiet}>
                  {t('quota_pool.no_window_limit', { window: t('quota_pool.five_hour') })}
                </span>
                <i className={v.noBar} aria-hidden="true" />
              </li>
            ) : (
              <li
                key={id}
                data-limit-id={id}
                data-counted={id === countedId || undefined}
                data-unavailable={limit.remainingPercent === null || undefined}
              >
                <span className={v.limitName}>
                  {limitName(limit)}
                  {id === countedId && <small> · {t('quota_pool.counts_toward_total')}</small>}
                </span>
                {limit.remainingPercent === null ? (
                  <span className={v.unread}>
                    <IconAlertTriangle size={14} aria-hidden="true" />
                    {t('quota_pool.value_unavailable')}
                  </span>
                ) : (
                  <LimitValue percent={limit.remainingPercent} />
                )}
                <QuotaBar percent={limit.remainingPercent} />
                {limit.resetAtMs !== null && (
                  <small>{t('quota_pool.limit_resets', { date: date(limit.resetAtMs) })}</small>
                )}
              </li>
            )
          )}
        </ul>
      )}
      <div className={styles.factsLayout}>
        <FactSection
          key="usage"
          title={
            <>
              <span className={styles.cardTitle}>
                {t('quota_pool.facts_usage')}
                <span className={styles.cardTitleAside}>
                  {' · '}
                  {t('quota_pool.burn_last', { hours: dashboard.lookbackHours })}
                </span>
              </span>
              <span className={styles.burnDock}>
                {account.burnPointsPerHour !== null ? (
                  <>
                    <strong>{number(account.burnPointsPerHour)}</strong>{' '}
                    <span>{t('quota_pool.points_hour')}</span>
                  </>
                ) : (
                  <span data-state="notReported">{t('quota_pool.not_reported')}</span>
                )}
              </span>
            </>
          }
        >
          <Fact
            label={t('quota_pool.observed')}
            {...(account.observedAtMs !== null
              ? { state: 'known' as const, value: date(account.observedAtMs) }
              : {
                  state: 'notReported' as const,
                  reason: t('quota_pool.usage_not_reported_reason'),
                })}
          />
          {!account.windows.some((limit) => limit.resetAtMs === account.resetAtMs) && (
            <Fact
              label={t('quota_pool.account_reset', { window: windowLabel })}
              {...(account.resetAtMs !== null
                ? { state: 'known' as const, value: date(account.resetAtMs) }
                : {
                    state: 'notReported' as const,
                    reason: t('quota_pool.reset_time_not_reported_reason'),
                  })}
            />
          )}
          <Fact
            label={t(
              dashboard.window === 'weekly'
                ? 'quota_pool.predicted_empty_weekly'
                : 'quota_pool.predicted_empty_five_hour'
            )}
            {...(account.status !== 'ok'
              ? {
                  state: 'notReported' as const,
                  reason: t('quota_pool.forecast_not_reported_reason'),
                }
              : {
                  state: 'known' as const,
                  value:
                    account.emptyAtMs !== null
                      ? account.emptyAtMs <= dashboard.nowMs
                        ? t('quota_pool.empty_now')
                        : date(account.emptyAtMs)
                      : account.resetAtMs !== null
                        ? t('quota_pool.not_before_reset')
                        : t('quota_pool.after_range', { date: day(dashboard.toMs) }),
                })}
          />
        </FactSection>
        {/* One reset section per open row; the keys let it move without remounting. */}
        {stacked && resets}
        <FactSection key="billing" title={t('quota_pool.facts_billing')}>
          <BillingFacts
            billing={account.billing ?? null}
            nowMs={dashboard.nowMs}
            formatDate={date}
            basisOverrides={ESTIMATE_BASIS_OVERRIDES}
          />
        </FactSection>
        {!stacked && resets}
      </div>
      {estimatedRenewal && (
        <p className={styles.renewalCaveat}>{t('quota_pool.billing_estimate_caveat')}</p>
      )}
    </div>
  );
}
