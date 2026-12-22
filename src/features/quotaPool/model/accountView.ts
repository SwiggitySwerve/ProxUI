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

const FIVE_HOUR = 'five-hour';
const PLAN_LIMITS = [FIVE_HOUR, 'weekly', 'seven-day'];

/**
 * An opened account's limits: the counted one, the plan's other one, then the rest, so a limit keeps
 * its place from one account to the next. A null limit is the 5-hour one a plan doesn't have.
 */
export function limitBlocks(
  account: PoolAccount,
  countedId: string | null | undefined
): { id: string; limit: AccountQuotaWindow | null }[] {
  const blocks: { id: string; limit: AccountQuotaWindow | null }[] = account.windows.map(
    (limit) => ({ id: limit.id, limit })
  );
  if (account.noFiveHourLimit && !blocks.some(({ id }) => id === FIVE_HOUR))
    blocks.push({ id: FIVE_HOUR, limit: null });
  const rank = (id: string) => (id === countedId ? 0 : PLAN_LIMITS.includes(id) ? 1 : 2);
  return blocks.sort((a, b) => rank(a.id) - rank(b.id));
}
