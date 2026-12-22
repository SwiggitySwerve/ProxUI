import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import type { AccountSort } from './model/accountOrder';

/** What the reader has opened, searched and sorted in one pool. */
export interface PoolMemory {
  chartOpen: boolean;
  openIds: ReadonlySet<string>;
  query: string;
  sort: AccountSort;
  filter: 'low' | 'affected' | null;
  showAll: boolean;
}

/** Everything starts closed: only the reader opens a chart or a row. */
export const UNTOUCHED: PoolMemory = {
  chartOpen: false,
  openIds: new Set(),
  query: '',
  sort: 'name',
  filter: null,
  showAll: false,
};

type Change = (current: PoolMemory) => Partial<PoolMemory>;

export interface PageMemory {
  of: (pool: string) => PoolMemory;
  change: (pool: string, change: Change) => void;
}

/** Outside the page (a pool drawn alone) nothing is kept. */
export const PageMemoryContext = createContext<PageMemory>({
  of: () => UNTOUCHED,
  change: () => {},
});

/**
 * Held by the page, not by the pools it draws: another window, date, layout or provider unmounts
 * those, and what the reader opened must outlast that.
 */
export function useNewPageMemory(): PageMemory {
  const [pools, setPools] = useState<Readonly<Record<string, PoolMemory>>>({});
  const change = useCallback(
    (pool: string, next: Change) =>
      setPools((current) => {
        const before = current[pool] ?? UNTOUCHED;
        return { ...current, [pool]: { ...before, ...next(before) } };
      }),
    []
  );
  return useMemo(() => ({ of: (pool) => pools[pool] ?? UNTOUCHED, change }), [pools, change]);
}

export function usePoolMemory(pool: string) {
  const { of, change } = useContext(PageMemoryContext);
  return [of(pool), (next: Change) => change(pool, next)] as const;
}
