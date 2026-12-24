import type { PoolProfile } from '../../src/domain/providerCatalog';
import { BUILT_IN_PLANS } from '../../src/domain/quotaPool/planWeights';
import { isBuiltInPoolProvider } from '../../src/domain/quotaPool/providers';
import type { PoolProviderId } from '../../src/domain/quotaPool/types';
import { isRecord } from '../../src/utils/helpers';
import { normalizePlanType, parseCodexUsagePayload } from '../../src/utils/quota/parsers';
import type { QuotaSample } from './types';
import { fiveHourWindowPresent, sameResetCycle } from './values';

export { POINTS_PER_UNIT } from '../../src/domain/quotaPool/planWeights';

const owns = (record: object, key: string) => Object.prototype.hasOwnProperty.call(record, key);

export function planWeight(
  provider: PoolProviderId,
  plan: string | null | undefined,
  overrides?: PoolProfile['planUnits'],
  displayName?: string
): { multiplier: number; label: string | null; known: boolean } {
  if (isBuiltInPoolProvider(provider)) {
    const { tiers } = BUILT_IN_PLANS[provider];
    const entry = plan && owns(tiers, plan) ? tiers[plan] : undefined;
    return entry
      ? { multiplier: entry.multiplier, label: entry.label, known: true }
      : { multiplier: 1, label: plan || null, known: false };
  }
  // Only an identified plan can be weighted; an account that names none stays one unknown unit.
  const units = plan && overrides && owns(overrides, plan) ? overrides[plan] : undefined;
  return { multiplier: units ?? 1, label: displayName ?? plan ?? null, known: units !== undefined };
}

/**
 * The plan in force at `atMs`: the newest change at or before it, else the earliest known plan.
 * Without a history, the current plan.
 */
export function planAt(
  account: { plan?: string; planHistory?: readonly { plan: string; fromMs: number }[] },
  atMs: number
): string | undefined {
  const history = account.planHistory;
  if (!history?.length) return account.plan;
  let plan = history[0].plan;
  for (const entry of history) if (entry.fromMs <= atMs) plan = entry.plan;
  // An empty entry marks a time the provider named no plan.
  return plan || undefined;
}

/** A rise this large within one cycle is a capacity change: usage only lowers what is left. */
const PLAN_SIGNAL_PERCENT = 20;

type PoolReading = Pick<QuotaSample, 'window' | 'remainingPercent' | 'resetAtMs'>;

function hasFiveHourWindow(readings: readonly PoolReading[]): boolean | undefined {
  return fiveHourWindowPresent(
    readings.find((sample) => sample.window === 'weekly'),
    readings.find((sample) => sample.window === 'five-hour')
  );
}

/**
 * Ask for the plan early if a five-hour window appears or disappears, a window in use
 * restarts before its reset, or the balance rises by at least PLAN_SIGNAL_PERCENT points
 * within one cycle. Only account-wide readings count. Heavy use can explain a drop, and
 * an idle window at 100% may slide its reset on every poll.
 */
export function planChangeSuspected(
  previous: readonly PoolReading[] | undefined,
  next: readonly PoolReading[],
  nowMs: number
): boolean {
  if (!previous) return false;
  const hadFiveHour = hasFiveHourWindow(previous);
  const hasFiveHour = hasFiveHourWindow(next);
  if (hadFiveHour !== undefined && hasFiveHour !== undefined && hadFiveHour !== hasFiveHour)
    return true;
  return next.some((window) => {
    const before = previous.find((candidate) => candidate.window === window.window);
    if (
      !before ||
      before.remainingPercent === null ||
      window.remainingPercent === null ||
      before.resetAtMs === null ||
      window.resetAtMs === null
    ) {
      return false;
    }
    if (!sameResetCycle(window.resetAtMs, before.resetAtMs)) {
      return (
        before.remainingPercent < 100 &&
        before.resetAtMs > nowMs &&
        !sameResetCycle(before.resetAtMs, nowMs)
      );
    }
    return window.remainingPercent - before.remainingPercent >= PLAN_SIGNAL_PERCENT;
  });
}

/** ChatGPT's usage response names the plan, e.g. "pro" or "promax". */
export function planFromCodexUsage(body: unknown): string | null {
  return normalizePlanType(parseCodexUsagePayload(body)?.plan_type);
}

/** Claude's OAuth profile names the plan as a rate-limit tier or an organization type; prefer
 * whichever the table knows (Pro accounts report a generic tier but a "claude_pro" type). */
export function planFromClaudeProfile(body: unknown): string | null {
  let profile: unknown = body;
  if (typeof body === 'string') {
    try {
      profile = JSON.parse(body);
    } catch {
      return null;
    }
  }
  const organization = isRecord(profile) ? profile.organization : null;
  if (!isRecord(organization)) return null;
  const candidates = [organization.rate_limit_tier, organization.organization_type]
    .map(normalizePlanType)
    .filter((plan): plan is string => plan !== null);
  return candidates.find((plan) => planWeight('claude', plan).known) ?? candidates[0] ?? null;
}
