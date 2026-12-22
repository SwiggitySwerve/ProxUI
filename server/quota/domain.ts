import type { AccountBilling } from '../../src/domain/accountBilling';
import { combinedPools } from './combined';
import { maskIdentifier } from '../../src/domain/quotaPool/mask';
import { poolProviderViewId } from '../../src/domain/quotaPool/providers';
import { profileWindowId } from '../../src/domain/quotaWindows/normalized';
import { discoveredProviders, type DiscoveryState } from './discoveredProviders';
import { sameResetCycle, sumKnown, weeklyOnlyAccountIds } from './values';
import type {
  AccountQuotaWindow,
  AccountResets,
  CombinedPoolResult,
  PoolAccount,
  PoolDashboard,
  PoolPoint,
  PoolProviderId,
  PoolReset,
  PoolWindow,
  QuotaPool,
} from '../../src/domain/quotaPool/types';
import {
  DAY_MS,
  EXHAUSTED_STALE_MS,
  HOUR_MS,
  MIN_RATE_SPAN_MS,
  REFRESH_INTERVAL_MS,
  STALE_MS,
} from './types';
import { planAt, planWeight, POINTS_PER_UNIT } from './plans';
import {
  QUOTA_PROVIDERS,
  type QuotaSample,
  type QuotaSourceView,
  type StoredAccount,
} from './types';

export interface DashboardOptions {
  nowMs: number;
  window: PoolWindow;
  lookbackHours: 1 | 3 | 6;
  multiplier: 0 | 0.5 | 1 | 2;
  offsetDays: number;
  reveal: boolean;
}
export interface CollectionState {
  historyStartedAtMs: number | null;
  lastRefreshAtMs: number | null;
  nextRefreshAtMs: number;
  refreshing: boolean;
  issues: PoolDashboard['issues'];
  sources?: readonly QuotaSourceView[];
  billing?: ReadonlyMap<string, AccountBilling>;
  /**
   * Accounts whose newest reading was weekly-only (`weeklyOnlyAccountIds` over every window's
   * latest samples). The dashboard is built from one window's samples, so the caller supplies it;
   * without it, the samples given are searched.
   */
  weeklyOnly?: ReadonlySet<string>;
  /** Accounts the collector reads every 30 minutes (`QuotaCollector.exhausted`). */
  exhausted?: ReadonlySet<string>;
  resets?: ReadonlyMap<string, AccountResets>;
  windows?: ReadonlyMap<string, readonly AccountQuotaWindow[]>;
  discovery?: DiscoveryState;
}
type Rates = { burn: number | null; drain: number | null };

function latestIndex(samples: QuotaSample[], atMs: number): number {
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid].observedAtMs <= atMs) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/**
 * How long the reading at `index` stays current at `atMs`. An account's newest reading gets
 * `newestMs`: longer only while the collector holds the account quiet. An earlier reading at 0%
 * held until its reset (a fully used account was read every 30 minutes); any other, `STALE_MS`.
 */
function currentForMs(samples: QuotaSample[], index: number, atMs: number, newestMs: number) {
  if (index === samples.length - 1) return newestMs;
  const { remainingPercent, resetAtMs } = samples[index];
  return remainingPercent === 0 && (resetAtMs === null || resetAtMs > atMs)
    ? EXHAUSTED_STALE_MS
    : STALE_MS;
}

/**
 * Two readings of one cycle with the same balance, no further apart than a fully used account's
 * checks: nothing was used between them, so the interval is measured even past `STALE_MS`.
 */
function unchanged(before: QuotaSample, after: QuotaSample): boolean {
  return (
    before.remainingPercent !== null &&
    before.remainingPercent === after.remainingPercent &&
    after.observedAtMs - before.observedAtMs <= EXHAUSTED_STALE_MS &&
    (before.resetAtMs === null
      ? after.resetAtMs === null
      : after.resetAtMs !== null &&
        sameResetCycle(before.resetAtMs, after.resetAtMs) &&
        before.resetAtMs > after.observedAtMs)
  );
}

/**
 * Two readings of one reset cycle with the balance lower: what was used between them is their
 * difference however far apart they are; only when within the gap it was used is unknown. An
 * unchanged balance across a longer gap (e.g. a disabled account) is no measure of demand.
 */
function bridged(before: QuotaSample, after: QuotaSample): boolean {
  return (
    before.remainingPercent !== null &&
    after.remainingPercent !== null &&
    after.remainingPercent < before.remainingPercent &&
    before.resetAtMs !== null &&
    after.resetAtMs !== null &&
    sameResetCycle(before.resetAtMs, after.resetAtMs) &&
    before.resetAtMs > after.observedAtMs
  );
}

/**
 * The largest rise within one reset cycle that is still the provider's own jitter (percent of the
 * window). Gemini's balance bounces by up to about 1.5; the smallest real refill recorded is 14.
 */
const JITTER_PERCENT = 2;

/**
 * Only measured intervals count. A gap within one reset cycle (`bridged`) counts as its average;
 * a gap across a reset or a rise never becomes fabricated consumption. An interval that began
 * before the lookback counts only its share inside it. With
 * `weights` (each sample's plan weight, by index), rates are in points, and an interval across a
 * plan change is skipped: the step is the new plan's scale, not consumption. `newestMs`: how long
 * the account's newest reading stays current (`currentForMs`).
 */
export function measuredRates(
  samples: QuotaSample[],
  atMs: number,
  hours: number,
  weights?: readonly number[],
  newestMs = STALE_MS
): Rates {
  const end = latestIndex(samples, atMs);
  const next = samples[end + 1];
  if (
    end < 1 ||
    samples[end].remainingPercent === null ||
    (atMs - samples[end].observedAtMs > currentForMs(samples, end, atMs, newestMs) &&
      !(next && unchanged(samples[end], next)))
  )
    return { burn: null, drain: null };
  let burn = 0;
  let burnSpan = 0;
  let net = 0;
  let netSpan = 0;
  const since = atMs - hours * HOUR_MS;
  for (let i = end; i > 0; i--) {
    const current = samples[i];
    const previous = samples[i - 1];
    if (current.observedAtMs <= since) break;
    if (current.remainingPercent === null || previous.remainingPercent === null) continue;
    const elapsed = current.observedAtMs - previous.observedAtMs;
    if (
      elapsed <= 0 ||
      (elapsed > STALE_MS && !unchanged(previous, current) && !bridged(previous, current))
    )
      continue;
    const weight = weights?.[i] ?? 1;
    if (weights && weights[i - 1] !== weight) continue;
    const share = previous.observedAtMs < since ? (current.observedAtMs - since) / elapsed : 1;
    const delta = (previous.remainingPercent - current.remainingPercent) * weight * share;
    net += delta;
    netSpan += elapsed * share;
    // Absolute reset times may differ slightly when derived from seconds remaining.
    const sameCycle =
      previous.resetAtMs !== null &&
      current.resetAtMs !== null &&
      sameResetCycle(previous.resetAtMs, current.resetAtMs) &&
      previous.resetAtMs > current.observedAtMs;
    // A small rise takes back the dip it follows, so a balance that bounces in place burns nothing;
    // a larger one is a refill, which never offsets use.
    const rise = current.remainingPercent - previous.remainingPercent;
    if (sameCycle && rise <= JITTER_PERCENT) {
      burn += delta;
      burnSpan += elapsed * share;
    }
  }
  return {
    burn: burnSpan >= MIN_RATE_SPAN_MS ? (Math.max(0, burn) * HOUR_MS) / burnSpan : null,
    drain: netSpan >= MIN_RATE_SPAN_MS ? (net * HOUR_MS) / netSpan : null,
  };
}

function currentSample(
  samples: QuotaSample[],
  atMs: number,
  newestMs = STALE_MS
): (QuotaSample & { remainingPercent: number }) | undefined {
  const index = latestIndex(samples, atMs);
  const sample = samples[index];
  if (
    !sample ||
    sample.remainingPercent === null ||
    atMs - sample.observedAtMs > currentForMs(samples, index, atMs, newestMs)
  )
    return;
  if (sample.resetAtMs !== null && sample.resetAtMs <= atMs) return;
  return { ...sample, remainingPercent: sample.remainingPercent };
}

/**
 * A recorded balance for history only. One quiet account (e.g. disabled for a while) never blanks
 * the pool: its share comes from its own readings. A fresh sample wins. Otherwise, from its last
 * reading before the silence:
 * - same reset cycle on both sides and no rise: the straight line between the two readings;
 * - its cycle has not reset yet: that last reading, held (a reset used in between shows at the
 *   next reading, not before);
 * - its cycle reset during the silence: 100%, the window the reset restored.
 * These are estimates bounded by real readings; usage between readings that the account never
 * reported can still be missed. Only a gap the account later reports after is filled; an explicit
 * missing observation, no reading yet, or the stretch after its last reading stays unknown, unless
 * the account's polls have failed since that reading (`failing`, e.g. it needs re-auth): then its
 * last reading stands in, as it does in the pool's current total.
 */
/**
 * The recorded balance in points: each reading counts at the weight of the plan in force when it
 * was taken (`weights`, by sample index), also when it is held or carried to a later time, and no
 * line is drawn between readings under different plans.
 */
function recordedPoints(
  samples: QuotaSample[],
  weights: readonly number[],
  atMs: number,
  failing = false,
  newestMs = STALE_MS
): number | null {
  const index = latestIndex(samples, atMs);
  const current = currentSample(samples, atMs, newestMs);
  if (current) return current.remainingPercent * weights[index];
  const before = samples[index];
  const after = samples[index + 1];
  // Only a gap the account later reports after is filled; past its last reading it stays unknown
  // unless its polls are failing.
  if (!before || (!after && !failing) || before.remainingPercent === null) return null;
  const weight = weights[index];
  if (before.resetAtMs !== null && before.resetAtMs <= atMs) return 100 * weight;
  if (!after) return before.remainingPercent * weight;
  if (
    after.remainingPercent !== null &&
    weights[index + 1] === weight &&
    before.resetAtMs !== null &&
    after.resetAtMs !== null &&
    sameResetCycle(before.resetAtMs, after.resetAtMs) &&
    after.remainingPercent <= before.remainingPercent
  ) {
    const share = (atMs - before.observedAtMs) / (after.observedAtMs - before.observedAtMs);
    return (
      (before.remainingPercent + (after.remainingPercent - before.remainingPercent) * share) *
      weight
    );
  }
  return before.remainingPercent * weight;
}

interface ForecastInput {
  remaining: number;
  rate: number;
  resetAtMs: number;
  periodHours: number;
  /** Points restored at each reset. */
  capacity: number;
  /** A failing account (e.g. needs re-auth) keeps its balance but serves none of the demand. */
  idle?: boolean;
}
export function projectPool(inputs: ForecastInput[], nowMs: number, toMs: number) {
  const accounts = inputs.map((input) => ({ ...input }));
  const points: PoolPoint[] = [];
  const resets: PoolReset[] = [];
  let firstEmptyAtMs: number | null = null;
  let poolEmptyAtMs: number | null = null;
  let time = nowMs;
  const record = () => {
    const remaining = accounts.reduce((sum, a) => sum + a.remaining, 0);
    points.push({
      atMs: time,
      remainingPoints: remaining,
      burnPointsPerHour: null,
      drainPointsPerHour: null,
    });
    if (accounts.some((a) => a.remaining <= 1e-8) && firstEmptyAtMs === null) firstEmptyAtMs = time;
    if (remaining <= 1e-8 && poolEmptyAtMs === null) poolEmptyAtMs = time;
  };
  if (!accounts.length) return { points, resets, firstEmptyAtMs, poolEmptyAtMs };
  // The proxies route fill-first: the pool's whole measured demand lands on one account at a
  // time, and moves on when it drains. Serve from the account with quota whose window resets
  // soonest (use it before it expires), so a reset account takes over the demand instead of
  // idling at its own past rate.
  const demand = accounts.reduce((sum, a) => sum + a.rate, 0);
  record();
  while (time < toMs) {
    const nextReset = Math.min(...accounts.map((a) => a.resetAtMs));
    const serving = accounts.reduce<(typeof accounts)[number] | undefined>(
      (best, a) =>
        !a.idle && a.remaining > 1e-8 && (!best || a.resetAtMs < best.resetAtMs) ? a : best,
      undefined
    );
    const nextEmpty =
      serving && demand > 0 ? time + (serving.remaining / demand) * HOUR_MS : Infinity;
    const next = Math.min(time + HOUR_MS / 2, nextReset, nextEmpty, toMs);
    if (next < time || (next === time && nextEmpty !== time))
      throw new Error('Invalid forecast cycle');
    if (serving) {
      // Epoch timestamps lose sub-millisecond precision. The depletion event owns
      // the zero balance; subtracting elapsed time can leave a tiny residual.
      serving.remaining =
        nextEmpty <= next ? 0 : Math.max(0, serving.remaining - (demand * (next - time)) / HOUR_MS);
    }
    time = next;
    record();
    let gain = 0;
    for (const account of accounts) {
      if (account.resetAtMs <= time) {
        gain += account.capacity - account.remaining;
        account.remaining = account.capacity;
        account.resetAtMs += account.periodHours * HOUR_MS;
      }
    }
    if (nextReset <= time) {
      resets.push({ atMs: time, gainPoints: gain });
      record();
    }
  }
  return { points, resets, firstEmptyAtMs, poolEmptyAtMs };
}

/** The account's plan weight at `atMs`: the plan in force then (`planAt`), not today's. */
type AccountWeight = (account: StoredAccount, atMs: number) => ReturnType<typeof planWeight>;

function accountHistories(
  accounts: StoredAccount[],
  samples: QuotaSample[],
  weightOf: AccountWeight,
  lookbackHours: number,
  exhausted: ReadonlySet<string>
) {
  // Percent of one account's window times the plan weight in force when it was read gives pool
  // points, so a plan change rescales readings from then on, never the ones before it.
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const scale = (id: string, value: number | null, atMs: number) =>
    value === null ? null : value * weightOf(byId.get(id)!, atMs).multiplier;
  const histories = new Map<string, QuotaSample[]>();
  for (const a of accounts) histories.set(a.id, []);
  for (const sample of samples) histories.get(sample.accountId)?.push(sample);
  // Each sample's weight, resolved once, by index into its sorted history.
  const weights = new Map<string, number[]>();
  for (const [id, history] of histories) {
    history.sort((a, b) => a.observedAtMs - b.observedAtMs);
    weights.set(
      id,
      history.map((sample) => weightOf(byId.get(id)!, sample.observedAtMs).multiplier)
    );
  }
  /** How long an account's newest reading stays current: longer while it is read every 30 min. */
  const staleMs = (id: string) => (exhausted.has(id) ? EXHAUSTED_STALE_MS : STALE_MS);
  /** The recorded balance at `atMs`, in points. */
  const recorded = (id: string, atMs: number, failing = false) =>
    recordedPoints(histories.get(id)!, weights.get(id)!, atMs, failing, staleMs(id));
  /** Burn and drain in points per hour, measured up to `atMs`. */
  const rates = (id: string, atMs: number) =>
    measuredRates(histories.get(id)!, atMs, lookbackHours, weights.get(id), staleMs(id));
  return { scale, recorded, rates, histories, weights, staleMs };
}

/** The sum of the values that are known; unknown only when none is. */
function sumMeasured(values: (number | null)[]): number | null {
  const known = values.filter((v): v is number => v !== null);
  return known.length ? known.reduce((sum, v) => sum + v, 0) : null;
}

function lastReadingAt(history: readonly QuotaSample[]): number {
  return history.length ? history[history.length - 1].observedAtMs : -Infinity;
}

/** The account's polls have failed since its last reading (e.g. its sign-in needs renewing). */
function failingSince(account: StoredAccount, history: readonly QuotaSample[]): boolean {
  return (
    account.lastErrorAtMs !== null &&
    history.length > 0 &&
    account.lastErrorAtMs >= lastReadingAt(history)
  );
}

function recordedHistory(
  active: StoredAccount[],
  samples: QuotaSample[],
  options: DashboardOptions,
  fromMs: number,
  toMs: number,
  { recorded, rates, histories, weights, staleMs }: ReturnType<typeof accountHistories>,
  sharedTimes?: readonly number[]
): PoolPoint[] {
  const { nowMs } = options;
  const bucketTimes = new Map<number, number>();
  for (const sample of samples) {
    if (
      !active.some((a) => a.id === sample.accountId) ||
      sample.observedAtMs < fromMs ||
      sample.observedAtMs > Math.min(nowMs, toMs)
    )
      continue;
    const bucket = Math.floor(sample.observedAtMs / REFRESH_INTERVAL_MS);
    bucketTimes.set(bucket, Math.max(bucketTimes.get(bucket) ?? 0, sample.observedAtMs));
  }
  // A disabled account's final reading is a point of its own: it leaves the pool right after it,
  // so a later reading in the same bucket must not stand in for it.
  const finalReadings = active
    .filter((a) => a.disabled)
    .map((a) => lastReadingAt(histories.get(a.id)!))
    .filter((atMs) => atMs >= fromMs && atMs <= Math.min(nowMs, toMs));
  const times = sharedTimes
    ? [...sharedTimes]
    : [...new Set([...bucketTimes.values(), ...finalReadings])].sort((a, b) => a - b);
  // Nothing reported in range, but a failing account's reading from before it stands in (e.g. a
  // lone account that has needed re-auth for longer than the range): its held line spans the
  // range, stepping up at its window's reset if that falls inside.
  const end = Math.min(nowMs, toMs);
  const carried =
    times.length || fromMs >= end
      ? []
      : active.flatMap((a) => {
          const history = histories.get(a.id)!;
          const last = history[history.length - 1];
          return !a.disabled &&
            failingSince(a, history) &&
            last.observedAtMs < fromMs &&
            last.remainingPercent !== null
            ? [last]
            : [];
        });
  if (carried.length) {
    // The held value up to 1 ms before each reset, so the line steps there instead of sloping.
    const resets = carried.flatMap((last) =>
      last.resetAtMs !== null && last.resetAtMs > fromMs && last.resetAtMs <= end
        ? [last.resetAtMs - 1, last.resetAtMs]
        : []
    );
    times.push(...new Set([fromMs, ...resets.sort((a, b) => a - b), end]));
  }
  // A gap is no outage when every member that had reported spans it with its own readings and kept
  // its balance (fully used accounts are read every 30 minutes) or used some of one reset cycle
  // under one plan (drawn as the straight line between them), or its newest reading was still
  // current at its end. A disabled account past its last reading has left the pool. A gap longer
  // than a fully used account's checks that no member's readings span is always one.
  const outage = (from: number, to: number) => {
    if (to - from <= STALE_MS) return false;
    let spanned = false;
    for (const a of active) {
      const history = histories.get(a.id)!;
      if (a.disabled && to > lastReadingAt(history)) continue;
      const index = latestIndex(history, from);
      if (index < 0) continue;
      const next = history[index + 1];
      if (!next) {
        if (to - history[index].observedAtMs > staleMs(a.id)) return true;
        continue;
      }
      const weight = weights.get(a.id)!;
      if (
        !unchanged(history[index], next) &&
        !(bridged(history[index], next) && weight[index] === weight[index + 1])
      )
        return true;
      spanned = true;
    }
    return !spanned && to - from > EXHAUSTED_STALE_MS;
  };
  // A segment no member read within, that some member's own long gap bridges (one reset cycle,
  // the balance dropped), is drawn as that straight line, marked as estimated: how the use was
  // spread within it is unknown. Judged on each member's own readings, so a provider's lane in the
  // combined chart is estimated while another provider keeps reporting; any member with a
  // measured interval across it keeps the segment measured.
  const estimated = (from: number, to: number) => {
    let bridging = false;
    for (const a of active) {
      const history = histories.get(a.id)!;
      const index = latestIndex(history, from);
      const next = history[index + 1];
      if (index < 0 || !next) continue;
      if (next.observedAtMs < to) return false;
      const gap = next.observedAtMs - history[index].observedAtMs;
      if (gap > STALE_MS && bridged(history[index], next)) bridging = true;
      else if (history[index].remainingPercent !== null && next.remainingPercent !== null)
        return false;
    }
    return bridging && !outage(from, to);
  };
  // No reports at all is drawn as the last balance held flat until the next report: the point
  // 1 ms before that report repeats the previous point, and it is the only one that follows a gap.
  if (!sharedTimes) {
    for (let i = times.length - 1; i > 0; i--) {
      if (outage(times[i - 1], times[i])) times.splice(i, 0, times[i] - 1);
    }
  }
  return times.map((at, index): PoolPoint => {
    const held = index > 0 && outage(times[index - 1], at);
    const time = held ? times[index - 1] : at;
    // An account joins the pool at its first stored sample. Before that it was not a member,
    // so adding an account does not turn the pool's earlier history unknown. A disabled account
    // keeps what it recorded and leaves at its last reading, so disabling it (or retiring its
    // whole source) never erases the pool's past.
    const members = active.filter(
      (a) =>
        (a.firstSampleAtMs === undefined ||
          (a.firstSampleAtMs !== null && a.firstSampleAtMs <= time)) &&
        (!a.disabled || time <= lastReadingAt(histories.get(a.id)!))
    );
    const snapshots = members.map((a) =>
      recorded(a.id, time, failingSince(a, histories.get(a.id)!))
    );
    const historicalRates = members.map((a) => rates(a.id, time));
    return {
      atMs: at,
      remainingPoints: sumKnown(snapshots),
      // The members' measured rates, summed: one still measuring never blanks the line.
      burnPointsPerHour: held ? null : sumMeasured(historicalRates.map((r) => r.burn)),
      drainPointsPerHour: held ? null : sumMeasured(historicalRates.map((r) => r.drain)),
      ...(index > 0 && estimated(times[index - 1], at) ? { estimated: true as const } : {}),
    };
  });
}

/** Default account names, used unless emails are revealed. */
const POOL_PROVIDER_LABELS = new Map<PoolProviderId, string>(
  Object.entries({
    claude: 'Claude',
    codex: 'Codex',
    antigravity: 'Gemini',
  })
);

function buildPool(
  provider: PoolProviderId,
  source: StoredAccount[],
  samples: QuotaSample[],
  options: DashboardOptions,
  fromMs: number,
  toMs: number,
  inventoryFailed: boolean,
  weeklyOnly: ReadonlySet<string>,
  exhausted: ReadonlySet<string>,
  weightOf: AccountWeight,
  noMappedWindow: boolean,
  displayName?: string
): QuotaPool {
  const { nowMs, lookbackHours, multiplier } = options;
  const accounts = source
    .filter((a) => a.provider === provider && !a.retired)
    .sort((a, b) => a.id.localeCompare(b.id));
  const pointHistories = accountHistories(accounts, samples, weightOf, lookbackHours, exhausted);
  const { scale, rates: pointRates, histories, staleMs: staleAfter } = pointHistories;
  // Ultra accounts answered without a five-hour window: Anthropic removed that limit for verified
  // Ultra accounts on 2026-10-30. A successful answer is proof; a failed poll writes no sample.
  // Codex accounts are decided by the provider's own answer, not the plan: its latest successful
  // reading had a weekly window and no five-hour one (`weeklyOnlyAccountIds`).
  const lacksFiveHourLimit = (account: StoredAccount) => {
    const plan = weightOf(account, nowMs);
    return (
      options.window === 'five-hour' &&
      ((provider === 'claude' && plan.known && plan.multiplier === 20) ||
        (provider === 'codex' && weeklyOnly.has(account.id)))
    );
  };
  const forecastInputs: ForecastInput[] = [];
  // At least one account has a measured burn rate, so the forecast has demand to draw.
  let measuredDemand = false;
  // The current rates of the accounts read now ('ok'), the ones the forecast uses.
  const currentRates: { burn: number | null; drain: number | null }[] = [];
  // A stale or failing account's stand-in: its last reading at the plan it was read under, or the
  // current plan's full window once that window has reset.
  const heldPoints = (
    id: string,
    remainingPercent: number,
    resetAtMs: number | null,
    observedAtMs: number
  ) =>
    resetAtMs !== null && resetAtMs <= nowMs
      ? scale(id, POINTS_PER_UNIT, nowMs)!
      : scale(id, remainingPercent, observedAtMs)!;
  const accountViews: PoolAccount[] = accounts.map((account, index) => {
    const history = histories.get(account.id)!;
    const latest = history[latestIndex(history, nowMs)];
    const staleMs = staleAfter(account.id);
    const sample = currentSample(history, nowMs, staleMs);
    const status: PoolAccount['status'] = account.disabled
      ? 'disabled'
      : noMappedWindow
        ? 'no-limit'
        : // One failed poll must not hide a sample that is still fresh.
          account.lastErrorAtMs !== null &&
            (!latest ||
              (account.lastErrorAtMs >= latest.observedAtMs &&
                nowMs - latest.observedAtMs > staleMs))
          ? // Still listed but its polls fail (e.g. needs re-auth): its last successful answer
            // still proves it has no limit in this window.
            nowMs - account.lastSeenAtMs <= STALE_MS &&
            latest?.remainingPercent === null &&
            lacksFiveHourLimit(account)
            ? 'no-limit'
            : 'error'
          : nowMs - account.lastSeenAtMs > STALE_MS ||
              (latest && nowMs - latest.observedAtMs > staleMs)
            ? 'stale'
            : latest?.remainingPercent === null && lacksFiveHourLimit(account)
              ? 'no-limit'
              : latest?.remainingPercent === null
                ? 'missing-window'
                : latest && !sample
                  ? 'stale'
                  : !sample
                    ? 'missing-window'
                    : 'ok';
    const rates = status === 'ok' ? pointRates(account.id, nowMs) : { burn: null, drain: null };
    if (status === 'ok') currentRates.push(rates);
    // A reading counts at the plan it was taken under. Until one is taken under the current plan
    // there is nothing to forecast from (the pool stays collecting). A fresh sample is `latest`.
    const readUnderCurrentPlan =
      !!latest &&
      weightOf(account, latest.observedAtMs).multiplier === weightOf(account, nowMs).multiplier;
    if (
      status === 'ok' &&
      readUnderCurrentPlan &&
      sample?.resetAtMs &&
      sample.periodHours &&
      sample.periodHours > 0
    ) {
      // An account whose rate is still being measured (re-enabled, just added or just reset)
      // adds its balance and no demand of its own: the pool is the sum of its parts.
      if (rates.burn !== null) measuredDemand = true;
      forecastInputs.push({
        remaining: scale(account.id, sample.remainingPercent, sample.observedAtMs)!,
        rate: (rates.burn ?? 0) * multiplier,
        resetAtMs: sample.resetAtMs,
        periodHours: sample.periodHours,
        capacity: scale(account.id, POINTS_PER_UNIT, nowMs)!,
      });
    } else if (
      (status === 'error' || (status === 'stale' && readUnderCurrentPlan)) &&
      latest?.remainingPercent != null
    ) {
      // Its last reading stands in, with no demand of its own, so only its next reset changes
      // it, once, back to a full window: one already past left it full, and an unknown one leaves
      // it as it is. A failing account serves nothing; a stale one may still be routed to.
      forecastInputs.push({
        remaining: heldPoints(
          account.id,
          latest.remainingPercent,
          latest.resetAtMs,
          latest.observedAtMs
        ),
        rate: 0,
        resetAtMs:
          latest.resetAtMs !== null && latest.resetAtMs > nowMs ? latest.resetAtMs : Infinity,
        periodHours: Infinity,
        capacity: scale(account.id, POINTS_PER_UNIT, nowMs)!,
        idle: status === 'error',
      });
    }
    const emptyAt =
      sample && rates.burn !== null && rates.burn * multiplier > 0
        ? nowMs +
          (scale(account.id, sample.remainingPercent, sample.observedAtMs)! /
            (rates.burn * multiplier)) *
            HOUR_MS
        : null;
    const plan = weightOf(account, nowMs);
    const resetsAt = status === 'ok' && sample?.resetAtMs ? sample.resetAtMs : null;
    return {
      id: account.id,
      sourceAccountId: account.sourceAccountId ?? null,
      label: `${displayName ?? POOL_PROVIDER_LABELS.get(provider) ?? provider} ${index + 1}`,
      plan: {
        label: plan.label,
        capacityPoints: POINTS_PER_UNIT * plan.multiplier,
        known: plan.known,
      },
      identifier: maskIdentifier(account.email || account.name),
      ...(options.reveal ? { email: account.email || account.name } : {}),
      disabled: account.disabled,
      status,
      observedAtMs: latest?.observedAtMs ?? null,
      remainingPercent: latest?.remainingPercent ?? null,
      resetAtMs: latest?.resetAtMs ?? null,
      burnPointsPerHour: rates.burn,
      emptyAtMs:
        status !== 'ok'
          ? null
          : sample?.remainingPercent === 0
            ? nowMs
            : emptyAt !== null && sample?.resetAtMs && emptyAt <= sample.resetAtMs
              ? emptyAt
              : null,
      resetFromPoints:
        sample && resetsAt !== null && resetsAt > nowMs && rates.burn !== null
          ? Math.max(
              0,
              scale(account.id, sample.remainingPercent, sample.observedAtMs)! -
                (rates.burn * multiplier * (resetsAt - nowMs)) / HOUR_MS
            )
          : null,
      windows: [],
      // Filled by the collector's latest reset reading.
      resets: null,
      billing: null,
    };
  });
  // An account with no limit here has nothing to add to this window's pool.
  const unlimited = new Set(accountViews.filter((a) => a.status === 'no-limit').map((a) => a.id));
  const active = accounts.filter((a) => !a.disabled && !unlimited.has(a.id));
  const eligible = accountViews.filter((a) => !a.disabled && a.status !== 'no-limit');
  const loaded = eligible.filter((a) => a.status === 'ok');
  const complete = loaded.length === eligible.length && !inventoryFailed;
  // Each account is its own stream; the total aggregates what the streams know. A stale or failing
  // account adds its last reading (100% once its window has reset since), counted in
  // `estimatedCount`. An account with no reading, an explicit missing window or a failed inventory
  // leaves the total unknown: there is nothing to stand in for it.
  let estimatedCount = 0;
  const balances = eligible.map((view) => {
    if (view.status === 'ok') return scale(view.id, view.remainingPercent, view.observedAtMs!);
    if ((view.status !== 'stale' && view.status !== 'error') || view.remainingPercent === null)
      return null;
    estimatedCount += 1;
    return heldPoints(view.id, view.remainingPercent, view.resetAtMs, view.observedAtMs!);
  });
  const forecastState: QuotaPool['forecastState'] = noMappedWindow
    ? 'no-limit'
    : !eligible.length
      ? inventoryFailed
        ? 'partial'
        : unlimited.size
          ? 'no-limit'
          : 'no-accounts'
      : !complete
        ? eligible.some((a) => a.status === 'stale')
          ? 'stale'
          : 'partial'
        : forecastInputs.length !== active.length || !measuredDemand
          ? 'collecting'
          : 'ready';
  // A partial or stale pool still forecasts when every account that holds it back is a failing or
  // stale account with a stand-in balance: the note says the total is estimated, and the chart
  // keeps its forecast. One quiet account never switches the pool's forecast off. It needs measured
  // demand, unless no account can serve any (then only resets change it).
  const forecastable =
    forecastState === 'ready' ||
    ((forecastState === 'partial' || forecastState === 'stale') &&
      (measuredDemand || forecastInputs.every((input) => input.idle)) &&
      !inventoryFailed &&
      active.length > 0 &&
      forecastInputs.length === active.length);
  const projection = forecastable
    ? projectPool(forecastInputs, nowMs, Math.max(toMs, nowMs + 14 * DAY_MS))
    : { points: [], resets: [], firstEmptyAtMs: null, poolEmptyAtMs: null };
  const recorded = recordedHistory(
    accounts.filter((a) => !unlimited.has(a.id)),
    samples,
    options,
    fromMs,
    toMs,
    pointHistories
  );
  const nextResetAtMs = loaded.reduce<number | null>(
    (earliest, a) =>
      a.resetAtMs !== null && a.resetAtMs > nowMs
        ? Math.min(earliest ?? Infinity, a.resetAtMs)
        : earliest,
    null
  );
  return {
    provider,
    ...(displayName ? { displayName } : {}),
    accountCount: accounts.length,
    eligibleCount: eligible.length,
    loadedCount: loaded.length,
    capacityPoints: eligible.reduce((sum, a) => sum + a.plan.capacityPoints, 0),
    remainingPoints: inventoryFailed ? null : sumKnown(balances),
    estimatedCount,
    // The rates the accounts have measured, summed: one account still measuring (or quiet) never
    // blanks the pool's rate.
    burnPointsPerHour: inventoryFailed ? null : sumMeasured(currentRates.map((r) => r.burn)),
    drainPointsPerHour: inventoryFailed ? null : sumMeasured(currentRates.map((r) => r.drain)),
    forecastState,
    firstEmptyAtMs: projection.firstEmptyAtMs,
    poolEmptyAtMs: projection.poolEmptyAtMs,
    // The forecast's first reset, so its date and gain are one event; the observed one otherwise.
    nextResetAtMs: projection.resets[0]?.atMs ?? nextResetAtMs,
    nextResetGainPoints: projection.resets[0]?.gainPoints ?? null,
    recorded,
    projected: projection.points.filter((p) => p.atMs >= fromMs && p.atMs <= toMs),
    resets: projection.resets.filter((p) => p.atMs >= fromMs && p.atMs <= toMs),
    accounts: accountViews,
  };
}

export function buildDashboard(
  accounts: StoredAccount[],
  samples: QuotaSample[],
  options: DashboardOptions,
  collection: CollectionState
): PoolDashboard {
  const fromMs = Math.floor(options.nowMs / DAY_MS) * DAY_MS + (options.offsetDays - 3) * DAY_MS;
  const toMs = fromMs + 14 * DAY_MS;
  const filtered = samples.filter((s) => s.window === options.window);
  const {
    sources,
    windows,
    resets,
    billing,
    discovery,
    weeklyOnly: suppliedWeeklyOnly,
    exhausted: suppliedExhausted,
    ...state
  } = collection;
  const scopes = new Map<string, QuotaSourceView>();
  for (const source of sources ?? []) scopes.set(source.instanceId, source);
  for (const entry of [...accounts, ...collection.issues]) {
    if (entry.instanceId !== undefined && !scopes.has(entry.instanceId)) {
      scopes.set(entry.instanceId, {
        instanceId: entry.instanceId,
        sourceLabel: ('sourceLabel' in entry ? entry.sourceLabel : undefined) ?? entry.instanceId,
      });
    }
  }
  const scoped = sources !== undefined || scopes.size > 0;
  const discovered =
    discovery &&
    discoveredProviders(accounts, scopes, discovery, windows, options.nowMs, options.reveal);
  const weightOf: AccountWeight = (account, atMs) =>
    planWeight(
      account.provider,
      planAt(account, atMs),
      discovered?.pooled.get(account.instanceId ?? '')?.get(account.provider)?.profile.planUnits,
      discovery?.planLabels?.get(account.id)
    );
  const accountPlans = new Map(accounts.map((account) => [account.id, account.plan]));
  // From every window's samples (not `filtered`): the weekly view flags these accounts too.
  const weeklyOnly = suppliedWeeklyOnly ?? weeklyOnlyAccountIds(samples, options.nowMs);
  const exhausted = suppliedExhausted ?? new Set<string>();
  // Pools only for the providers a source is collected for. Where that is unknown (legacy history,
  // an instance no longer configured): Claude and Codex, and Antigravity once it has accounts.
  // Stored Antigravity history also stays visible if its source is still in the manifest even
  // though Antigravity is never collected from a hub.
  const hasStoredAntigravity = (instanceId?: string) =>
    accounts.some((a) => a.instanceId === instanceId && a.provider === 'antigravity');
  const scopeProviders = (scope?: QuotaSourceView) => {
    const base =
      scope?.providers ??
      QUOTA_PROVIDERS.filter(
        (provider) => provider !== 'antigravity' || hasStoredAntigravity(scope?.instanceId)
      );
    return [
      ...base,
      ...(!base.includes('antigravity') && hasStoredAntigravity(scope?.instanceId)
        ? (['antigravity'] as const)
        : []),
      ...(discovered?.pooled.get(scope?.instanceId ?? '')?.keys() ?? []),
    ];
  };
  const allPools = (scoped ? [...scopes.values()] : [undefined]).flatMap((scope) => {
    const source = scope && { instanceId: scope.instanceId, sourceLabel: scope.sourceLabel };
    const sourceEntry = sources?.find((entry) => entry.instanceId === source?.instanceId);
    return scopeProviders(scope).map((provider) => {
      const generic = discovered?.pooled.get(scope?.instanceId ?? '')?.get(provider);
      const providerNotCollected =
        sources !== undefined &&
        (!sourceEntry ||
          (provider === 'antigravity' &&
            sourceEntry.providers !== undefined &&
            !sourceEntry.providers.includes('antigravity')));
      return {
        ...buildPool(
          provider,
          accounts.filter((account) => account.instanceId === source?.instanceId),
          filtered,
          options,
          fromMs,
          toMs,
          providerNotCollected ||
            collection.issues.some(
              (issue) =>
                issue.instanceId === source?.instanceId &&
                issue.provider === provider &&
                issue.code === 'inventory-unavailable'
            ),
          weeklyOnly,
          exhausted,
          weightOf,
          generic !== undefined && profileWindowId(generic.profile, options.window) === null,
          generic?.displayName
        ),
        ...source,
      };
    });
  });
  // A source containing one supported provider does not create an empty sibling-provider card.
  // Retain empty results when the entire source is empty, and preserve failure visibility.
  const pools = allPools
    .map((pool) => ({
      ...pool,
      accounts: pool.accounts.map((account) => ({
        ...account,
        windows: [...(windows?.get(account.id) ?? [])],
        resets: resets?.get(account.id) ?? null,
        billing: billing?.get(account.id) ?? null,
        ...((pool.provider === 'claude' &&
          planWeight(pool.provider, accountPlans.get(account.id)).multiplier === 20 &&
          (windows?.get(account.id)?.length ?? 0) > 0 &&
          !windows?.get(account.id)?.some((limit) => limit.id === 'five-hour')) ||
        (pool.provider === 'codex' && weeklyOnly.has(account.id))
          ? { noFiveHourLimit: true }
          : {}),
      })),
    }))
    .filter(
      (pool) =>
        !scoped ||
        pool.accountCount > 0 ||
        !allPools.some((other) => other.instanceId === pool.instanceId && other.accountCount > 0) ||
        collection.issues.some(
          (issue) => issue.instanceId === pool.instanceId && issue.provider === pool.provider
        )
    );
  const history = (selected: QuotaPool[], times?: number[]) => {
    const unlimited = new Set(
      selected.flatMap((pool) =>
        pool.accounts
          .filter((account) => account.status === 'no-limit')
          .map((account) => account.id)
      )
    );
    const active = accounts.filter(
      (account) =>
        !account.retired &&
        !unlimited.has(account.id) &&
        selected.some(
          (pool) => pool.provider === account.provider && pool.instanceId === account.instanceId
        )
    );
    return recordedHistory(
      active,
      filtered,
      options,
      fromMs,
      toMs,
      accountHistories(active, filtered, weightOf, options.lookbackHours, exhausted),
      times
    );
  };
  const combined = (selected: QuotaPool[]): CombinedPoolResult => {
    const result = combinedPools(
      selected,
      (eligible) => history(eligible),
      (eligible, times) => eligible.map((pool) => history([pool], times))
    );
    if (!result.series) return result;
    const { remainingPoints, burnPointsPerHour } = result.series;
    const rate = (burnPointsPerHour ?? 0) * options.multiplier;
    return {
      ...result,
      series: {
        ...result.series,
        rateEmptyAtMs:
          remainingPoints !== null && rate > 0
            ? options.nowMs + (remainingPoints / rate) * HOUR_MS
            : null,
      },
    };
  };
  const combinedMembers = pools.filter(
    (pool) =>
      !discovered?.awaitingAuth.some(
        (entry) => entry.instanceId === pool.instanceId && entry.provider === pool.provider
      )
  );
  const providers = new Set<PoolProviderId>([
    ...QUOTA_PROVIDERS,
    ...combinedMembers.map((pool) => pool.provider),
  ]);
  return {
    nowMs: options.nowMs,
    fromMs,
    toMs,
    window: options.window,
    lookbackHours: options.lookbackHours,
    multiplier: options.multiplier,
    ...state,
    pools,
    ...(discovered && { awaitingAuth: discovered.awaitingAuth, unpooled: discovered.unpooled }),
    ...(discovery && { poolProfiles: discovery.poolProfiles }),
    combined: {
      all: combined(combinedMembers),
      ...Object.fromEntries(
        [...providers].map((provider) => [
          poolProviderViewId(provider),
          combined(combinedMembers.filter((pool) => pool.provider === provider)),
        ])
      ),
    },
    ...(scoped
      ? {
          unresolvedHistoryAccountCount: accounts.filter(
            (account) => account.instanceId === undefined
          ).length,
          combinations: [...providers].flatMap((provider) => {
            const local = pools.filter(
              (pool) =>
                pool.provider === provider &&
                (pool.accountCount > 0 ||
                  collection.issues.some(
                    (issue) => issue.instanceId === pool.instanceId && issue.provider === provider
                  ))
            );
            return local.length < 2
              ? []
              : [
                  {
                    provider,
                    reason: 'cross-source-combination-unverified' as const,
                    occurrenceCount: local.reduce((count, pool) => count + pool.accountCount, 0),
                    capacityPoints: null,
                    remainingPoints: null,
                    burnPointsPerHour: null,
                    drainPointsPerHour: null,
                    firstEmptyAtMs: null,
                    poolEmptyAtMs: null,
                    recorded: [] as [],
                    projected: [] as [],
                  },
                ];
          }),
        }
      : {}),
  };
}
