import { useTranslation } from 'react-i18next';
import { IconAlertTriangle, IconCheck, IconX } from '@/components/ui/icons';
import type { AccountSort } from './model/accountOrder';
import type { PoolRoster } from './usePoolRoster';
import styles from './QuotaPoolPage.module.scss';

/** Search, sort and filters for a long roster, or the way back from a filtered short one. */
export function RosterTools({ roster }: { roster: PoolRoster }) {
  const { t } = useTranslation();
  const { controls, filter, filtered, affected, lowCount, listed, shown, total } = roster;
  if (!controls && filter !== 'affected') return null;
  const chip = (name: 'low' | 'affected', label: string) => {
    const on = filter === name;
    const Icon = on ? IconCheck : IconAlertTriangle;
    return (
      <button
        type="button"
        className={styles.rosterLow}
        aria-pressed={on}
        onClick={() => roster.setFilter(on ? null : name)}
      >
        <Icon size={14} aria-hidden="true" />
        {label}
        {on && <IconX size={14} aria-hidden="true" className={styles.rosterClear} />}
      </button>
    );
  };
  return (
    <div className={styles.rosterTools}>
      {controls && (
        <>
          {/* The label stays in view whatever is typed; it is the field's accessible name. */}
          <label className={styles.rosterSearch}>
            <span className={styles.rosterSearchLabel}>{t('quota_pool.account_search')}</span>
            <input
              type="search"
              value={roster.query}
              onChange={(event) => roster.setQuery(event.target.value)}
            />
          </label>
          <label className={styles.rosterSort}>
            <span className={styles.rosterSearchLabel}>{t('quota_pool.account_sort_label')}</span>
            <select
              value={roster.sort}
              onChange={(event) => roster.setSort(event.target.value as AccountSort)}
              aria-label={t('quota_pool.account_sort')}
            >
              <option value="name">{t('quota_pool.sort_name')}</option>
              <option value="lowest">{t('quota_pool.sort_lowest')}</option>
            </select>
          </label>
        </>
      )}
      {(filter === 'affected' || (controls && affected.length > 0)) &&
        chip('affected', t('quota_pool.accounts_affected', { count: affected.length }))}
      {controls &&
        (lowCount > 0 || filter === 'low') &&
        chip(
          'low',
          t(filter === 'low' ? 'quota_pool.accounts_low_on' : 'quota_pool.accounts_low', {
            count: lowCount,
          })
        )}
      {/* Always the last item: D of T shown; while filtering, D of F matches shown · T total. */}
      <span className={styles.rosterCount} role="status">
        {!filtered
          ? t('quota_pool.accounts_shown', { shown: shown.length, total })
          : listed.length === 0
            ? t('quota_pool.accounts_no_match', { count: 0, total })
            : shown.length < listed.length
              ? t('quota_pool.accounts_matches_shown', {
                  shown: shown.length,
                  count: listed.length,
                  total,
                })
              : t('quota_pool.accounts_match_only', { count: listed.length, total })}
      </span>
    </div>
  );
}
