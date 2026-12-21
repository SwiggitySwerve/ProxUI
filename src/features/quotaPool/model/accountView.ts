import type { AccountQuotaWindow, PoolAccount } from '@/domain/quotaPool/types';

/** Points left on the counted limit: its percentage of the plan's weight. */
export const accountPoints = (account: PoolAccount): number | null =>
  account.remainingPercent === null
    ? null
    : (account.remainingPercent * account.plan.capacityPoints) / 100;

/** The limits beside the counted one, the lowest first; an unread one leads, as it needs a look. */
export const otherLimits = (
  account: PoolAccount,
  countedId: string | null | undefined
): AccountQuotaWindow[] =>
  account.windows
    .filter((limit) => limit.id !== countedId)
    .sort((a, b) => (a.remainingPercent ?? -1) - (b.remainingPercent ?? -1));

/** Every limit, the counted one first. */
export const orderedLimits = (
  account: PoolAccount,
  countedId: string | null | undefined
): AccountQuotaWindow[] =>
  [...account.windows].sort((a, b) => Number(b.id === countedId) - Number(a.id === countedId));
