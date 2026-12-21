import { useEffect, useRef, useState } from 'react';
import type { PoolAccount, QuotaPool } from '@/domain/quotaPool/types';
import { sortAccounts, type AccountSort } from './model/accountOrder';
import { isLowQuota } from './presentation';

/** Rosters longer than this get a search box and a sort, so one account can be found. */
const CONTROLS_MIN = 8;
/** Rows shown before "Show more", so a long roster doesn't bury the next pool. */
const PAGE = 25;

const hasLowLimit = (account: PoolAccount) =>
  account.windows.some((limit) => isLowQuota(limit.remainingPercent));

/** A pool's accounts as listed: searched, sorted, filtered and paged, with the rows left open. */
export function usePoolRoster(pool: QuotaPool, reveal: boolean, locale: string) {
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<AccountSort>('name');
  const [filter, setFilter] = useState<'low' | 'affected' | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(() => new Set());
  // Bumped by the notice's action; the effect then brings the first affected row into focus.
  const [focusRequest, setFocusRequest] = useState(0);
  const listRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!focusRequest) return;
    listRef.current?.scrollIntoView({ block: 'nearest' });
    listRef.current?.querySelector<HTMLElement>('summary')?.focus({ preventScroll: true });
  }, [focusRequest]);

  const nameOf = (account: PoolAccount) =>
    reveal && account.email ? account.email : (account.identifier ?? account.label);
  // The accounts holding the total back. The notice counts them and its action shows them in the
  // list, instead of naming masked addresses that wrap badly.
  const affected = pool.accounts.filter((account) =>
    pool.forecastState === 'partial'
      ? account.status === 'error' || account.status === 'missing-window'
      : pool.forecastState === 'stale' && account.status === 'stale'
  );
  const term = query.trim().toLowerCase();
  const matching = pool.accounts.filter(
    (account) => !term || nameOf(account).toLowerCase().includes(term)
  );
  const listed = sortAccounts(
    matching.filter((account) =>
      filter === 'low'
        ? hasLowLimit(account)
        : filter === 'affected'
          ? affected.includes(account)
          : true
    ),
    sort,
    nameOf,
    locale
  );
  const roster = {
    nameOf,
    controls: pool.accounts.length > CONTROLS_MIN,
    query,
    setQuery,
    sort,
    setSort,
    filter,
    setFilter,
    filtered: Boolean(term || filter),
    affected,
    /** Counted within the search, so the chip's number is what the filter will show. */
    lowCount: matching.filter(hasLowLimit).length,
    total: pool.accounts.length,
    listed,
    shown: showAll ? listed : listed.slice(0, PAGE),
    showAll: () => setShowAll(true),
    showAffected: () => {
      setFilter('affected');
      setQuery('');
      setShowAll(false);
      setFocusRequest((value) => value + 1);
    },
    isOpen: (id: string) => openIds.has(id),
    setOpen: (id: string, open: boolean) =>
      setOpenIds((current) => {
        if (current.has(id) === open) return current;
        const next = new Set(current);
        if (open) next.add(id);
        else next.delete(id);
        return next;
      }),
  };
  return [roster, listRef] as const;
}

export type PoolRoster = ReturnType<typeof usePoolRoster>[0];
