import type { ProviderLifecycleState } from '../../src/domain/providerCatalog';
import type { PoolProviderId, PoolWindow, ResetProviderId } from '../../src/domain/quotaPool/types';

export interface StoredAccount {
  id: string;
  instanceId?: string;
  /** Current `${instanceId}:${provider}:${digest}` identity, even when `id` is a migrated legacy one. */
  sourceAccountId?: string;
  provider: PoolProviderId;
  name: string;
  email: string | null;
  disabled: boolean;
  retired: boolean;
  /** When the account left its inventory; absent while active. Its rows are purged after 24 h. */
  retiredAtMs?: number;
  lastSeenAtMs: number;
  lastErrorAtMs: number | null;
  /** Latest plan the provider reported, e.g. "promax" or "default_claude_max_20x". */
  plan?: string;
  planObservedAtMs?: number;
  /** Each plan with the time it took effect, oldest first (`planAt` reads it). */
  planHistory?: { plan: string; fromMs: number }[];
  /** Earliest stored sample; null when it has none yet. Before it the account was not in the pool. */
  firstSampleAtMs?: number | null;
}

export { BUILT_IN_POOL_PROVIDERS as QUOTA_PROVIDERS } from '../../src/domain/quotaPool/providers';

export interface StoredCatalogProvider {
  instanceId: string;
  provider: PoolProviderId;
  displayName: string;
  lifecycle: ProviderLifecycleState;
  quotaSupported: boolean;
  firstSeenAtMs: number;
  lastSeenAtMs: number;
}

/** Stored in place of a retired account's file name; its email is cleared. */
export const RETIRED_ACCOUNT_NAME = 'retired';
/** Retired accounts that were not deleted by name keep their (anonymous) rows this long. */
export const RETIRED_GRACE_MS = 24 * 60 * 60 * 1000;

/** Accounts that changed membership in one inventory write; ids only, never names. */
export interface InventoryChange {
  added: string[];
  removed: string[];
  purged: string[];
}

/**
 * One inventory reconcile: membership changes plus `reread`, accounts worth reading at once because
 * they were signed in again or their sign-in now names a different plan (an upgrade or downgrade).
 */
export interface InventorySync extends InventoryChange {
  reread: string[];
}

export interface QuotaSourceView {
  instanceId: string;
  sourceLabel: string;
  /** The pool providers collected from this source; absent when not known. */
  providers?: readonly PoolProviderId[];
}

export interface QuotaSample {
  accountId: string;
  window: PoolWindow;
  observedAtMs: number;
  remainingPercent: number | null;
  resetAtMs: number | null;
  periodHours: number | null;
  /** Generic pool samples are tied to the bucket that produced them. */
  bucketId?: string;
}

/** What the collector held for one account at a moment: every usage window plus reset counts. */
export interface ResetReading {
  observedAtMs: number;
  windows: { id: string; remainingPercent: number | null; resetAtMs: number | null }[];
  resets: { available: number; usable: number; blocker: string | null } | null;
}

/** `pending` is a claim being sent; `unknown` one that may have been sent and never got an answer. */
export interface ResetEvent {
  id: number;
  accountId: string;
  provider: ResetProviderId;
  /** Claude: session, weekly, fable or full. Codex: its credit kind, `codex_rate_limits`. */
  kind: string;
  grantId: string | null;
  clientRequestId: string;
  outcome: string;
  requestedAtMs: number;
  settledAtMs: number | null;
  /** Whether the hub's routing cooldown was cleared after a spent reset; null when not tried. */
  cooldownCleared: boolean | null;
  before: ResetReading | null;
  after: ResetReading | null;
}

export { HOUR_MS, DAY_MS } from '../../src/utils/time/durations';
export const STALE_MS = 15 * 60_000;
export const MIN_RATE_SPAN_MS = 10 * 60_000;
export const REFRESH_INTERVAL_MS = 5 * 60_000;
// Anthropic's usage endpoint answers bursts with 429; polls under 90 s apart failed 25% of the time.
export const MANUAL_REFRESH_INTERVAL_MS = 4 * 60_000;
/** Two usage reads of one Claude account, by any path, are at least this far apart. */
export const CLAUDE_READ_SPACING_MS = 90_000;
/**
 * A fully used account (`exhaustedReadAtMs`) is read this often instead: only a window reset or a
 * claimed reset can raise it, and every needless read counts against the usage endpoint.
 */
export const EXHAUSTED_POLL_INTERVAL_MS = 30 * 60_000;
/** How long a fully used account's newest reading stays current: one failed check is no error. */
export const EXHAUSTED_STALE_MS = 2 * EXHAUSTED_POLL_INTERVAL_MS + STALE_MS;

/**
 * From one reading's samples (one per window): null unless a window is at 0% with its reset still
 * ahead. Otherwise the account is fully used and is next read at the earliest reset still ahead of
 * any of its windows (Infinity when none has one), since a reset changes what it shows.
 */
export function exhaustedReadAtMs(
  samples: readonly Pick<QuotaSample, 'remainingPercent' | 'resetAtMs'>[],
  atMs: number
): number | null {
  const ahead = samples.filter(({ resetAtMs }) => resetAtMs === null || resetAtMs > atMs);
  if (!ahead.some(({ remainingPercent }) => remainingPercent === 0)) return null;
  return Math.min(...ahead.map(({ resetAtMs }) => resetAtMs ?? Infinity));
}
