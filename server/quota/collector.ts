import {
  billingFromClaudeProfile,
  billingFromCodexSubscription,
  type AccountBilling,
} from '../../src/domain/accountBilling';
import { buildApiCallApi } from '../../src/services/api/apiCall';
import { readJson } from '../http/readJson';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { DeploymentSource } from '../../src/domain/providerSources/types';
import { loadSourceManifest } from '../providerSources/config';
import { LEGACY_SOURCE_MAPPING, legacyAccountId } from './identity';
import {
  ownsWaitingProvider,
  parseProviderCatalog,
  type ProviderCatalog,
} from '../../src/domain/providerCatalog';
import { isBuiltInPoolProvider } from '../../src/domain/quotaPool/providers';
import { discoveredPoolSamples } from './discoveredQuota';
import type { TFunction } from 'i18next';
import type {
  AccountQuotaWindow,
  AccountResets,
  BuiltInPoolProviderId,
  PoolDashboard,
  PoolProviderId,
} from '../../src/domain/quotaPool/types';
import { buildClaudeQuotaWindows } from '../../src/domain/quotaWindows/claude';
import { buildCodexQuotaWindows } from '../../src/domain/quotaWindows/codex';
import { decodeAntigravityQuotaWindows } from '../../src/domain/quotaWindows/antigravity';
import { laneOf } from '../../src/domain/quotaWindows/lanes';
import { decodeNormalizedQuota } from '../../src/domain/quotaWindows/normalized';
import {
  CLAUDE_PROFILE_URL,
  CLAUDE_USAGE_WINDOW_KEYS,
  CLAUDE_REQUEST_HEADERS,
  CODEX_USAGE_URL,
  CODEX_SUBSCRIPTION_URL,
  CODEX_RATE_LIMIT_RESET_CREDITS_URL,
  CODEX_REQUEST_HEADERS,
} from '../../src/utils/quota/constants';
import {
  normalizeCodexAccountCredits,
  parseAntigravityPayload,
  parseClaudeUsagePayload,
  parseCodexUsagePayload,
} from '../../src/utils/quota/parsers';
import { normalizeClaudeUsageSnapshot } from '../../src/services/api/claudeUsage';
import type { ClaudeUsageSnapshot } from '../../src/types/quota';
import { isRecord } from '../../src/utils/helpers';
import {
  AGY_ACTIVE_TTL_MS,
  readAgyRecentEvents,
  readAgySnapshotFile,
  readAgyStopFlag,
  type AgyStatusSnapshot,
} from './agySnapshot';
import { planChangeSuspected, planFromClaudeProfile, planFromCodexUsage } from './plans';
import { QuotaStore } from './store';
import type { InventorySourceState, InventorySourceStatus } from './inventory';
import { codexCreditExpiries, readAccountResets, withCodexCreditDetails } from './resets';
import { normalizeCodexResetCreditsPayload } from '../../src/utils/quota/resetCredits';
import {
  ANTHROPIC_API_ORIGIN,
  ANTHROPIC_RESET_GRANT_STATUS_PATH,
  parseAnthropicResetGrantStatus,
  type AnthropicResetGrantStatus,
} from '../../src/services/api/claudeResetGrants';
import {
  EXHAUSTED_POLL_INTERVAL_MS,
  CLAUDE_READ_SPACING_MS,
  EXHAUSTED_STALE_MS,
  MANUAL_REFRESH_INTERVAL_MS,
  STALE_MS,
  REFRESH_INTERVAL_MS,
  QUOTA_PROVIDERS,
  exhaustedReadAtMs,
  type InventorySync,
  type QuotaSample,
  type QuotaSourceView,
  type ResetReading,
  type StoredAccount,
} from './types';

/** A targeted read of one account starts at most this often. */
const ACCOUNT_REFRESH_FLOOR_MS = 20_000;
/**
 * Claude names the plan only in a separate profile read. Scheduled collections ask
 * again once this long has passed since the last ask, so an upgrade or downgrade reweights the
 * pool at the first collection after it, without a restart.
 */
const PLAN_REFRESH_MS = 30 * 60_000;
/**
 * A targeted read, or a poll whose windows suggest a plan change (`planChangeSuspected`), re-reads
 * the plan too, but not more often than this.
 */
const TARGETED_PLAN_FLOOR_MS = 5 * 60_000;
const BILLING_REFRESH_MS = 6 * 60 * 60 * 1000;
/** Codex credit details are re-read at most this often while their count is unchanged. */
const RESET_CREDITS_REFRESH_MS = 60 * 60 * 1000;
/** Floor between credit-detail attempts, so a failing endpoint is not hit every collection. */
const RESET_CREDITS_RETRY_MS = 15 * 60 * 1000;
/** Inventory-only syncs start at least this far apart, so a burst cannot hammer CLI-Proxy. */
const SYNC_FLOOR_MS = 1000;
const CATALOG_TIMEOUT_MS = 3_000;
/**
 * A read already in flight when the user deletes a credential can see the deletion and retire
 * (and scrub) the account before the explicit delete sync names it. The names of accounts retired
 * in the last few minutes stay in memory, never on disk, so that sync can still purge them.
 */
const RETIRED_NAME_MEMORY_MS = 10 * 60_000;
/** Poll interval for the local `agy` snapshot drop file while the collector runs. */
const AGY_WATCH_INTERVAL_MS = 15_000;

interface CollectorDependencies {
  fetcher?: typeof fetch;
  now?: () => number;
  /** Waits out the sync floor; injected by tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Optional local file path where the host `agy` snapshot script drops JSON readings. */
  agySnapshotPath?: string;
}
type CollectorOptions = CollectorDependencies &
  (
    | { sources: readonly DeploymentSource[]; revision: string }
    // Compatibility for existing injected tests only. Production always supplies the manifest.
    | { keyFile: string; origins?: Record<string, string>; fetcher: typeof fetch }
  );

interface CollectionSource {
  instanceId?: string;
  label: string;
  upstreamOrigin: string;
  managementKeyFile: string;
  providers: readonly BuiltInPoolProviderId[];
  /** The manifest's own provider list for this source, when it declares one. */
  declaredProviders?: readonly string[];
}

/**
 * The catalog entries Quota Management shows for one source: every provider with a credential,
 * and a waiting provider where Auth Files shows it too (`ownsWaitingProvider`) and that can be
 * signed in to, since its card offers Connect.
 */
export function sourceCatalogEntries(
  catalog: ProviderCatalog,
  declared: readonly string[],
  claimedElsewhere: readonly string[]
): ProviderCatalog['providers'] {
  return catalog.providers.filter(
    (entry) =>
      entry.credentials.total > 0 ||
      (entry.oauth !== null && ownsWaitingProvider(catalog, entry, declared, claimedElsewhere))
  );
}

/** One live account of its validated source, as handed to `withManagedAccount`. */
export interface ManagedAccount {
  provider: PoolProviderId;
  authIndex: string;
  chatgptAccountId: string | null;
  /** The hub's `/requests/api-call`, shaped as the shared src/services/api helpers expect. */
  api: ReturnType<typeof buildApiCallApi>;
  /** Any other management POST. Throws unless the hub answers 2xx. */
  post(path: string, body: Record<string, unknown>): Promise<unknown>;
}

interface InventoryAccount {
  account: StoredAccount;
  authIndex: string;
  chatgptAccountId: string | null;
  /** The plan the sign-in names (Codex `id_token.plan_type`); null when it names none. */
  signInPlan: string | null;
  /** When the hub took on this login (`adopted_at`); renewing it keeps the time. Null if unknown. */
  signedInAt: string | null;
  /** Only an explicit true-to-false transition can bring forward an exhausted account's read. */
  quotaBlocked: boolean | null;
  /** When the hub last completed a request on this account; null if unknown or sign-in is needed. */
  servedAtMs: number | null;
}

interface InventoryGroup {
  provider: PoolProviderId;
  accounts: InventoryAccount[];
  poll: boolean;
}

type DeleteScopes = ReadonlyMap<string | undefined, ReadonlySet<string>>;

function deletionNames(scopes: DeleteScopes, instanceId: string | undefined) {
  const common = scopes.get(undefined);
  const scoped = scopes.get(instanceId);
  return common && scoped && common !== scoped
    ? new Set([...common, ...scoped])
    : (scoped ?? common);
}

function collectionSource(source: DeploymentSource): CollectionSource {
  const declared = source.providers;
  // Never Antigravity: Google's terms bar third-party use of its sign-in, so prox-history neither
  // inventories nor reads it on any hub (docs/PROX-SETUP.md). Its stored history stays readable.
  const providers = QUOTA_PROVIDERS.filter(
    (id) =>
      id !== 'antigravity' &&
      (!declared || declared.some((provider) => provider === 'claude' || provider === 'codex'))
  );
  return Object.freeze({
    ...source,
    providers: Object.freeze(providers),
    ...(declared ? { declaredProviders: declared } : {}),
  });
}

const REQUEST_TIMEOUT_MS = 20_000;
/** An account whose usage stays refused while its requests succeed is not re-read on each one. */
const RECOVERY_INTERVAL_MS = 15 * 60_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
// Builders require i18next's branded function; labels are not persisted or exposed here.
const label = ((key: string) => key) as TFunction;

function boundedString(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= max &&
    [...value].every((character) => {
      const code = character.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
  );
}

function inventory(payload: unknown, provider: PoolProviderId, nowMs: number): InventoryAccount[] {
  if (
    !isRecord(payload) ||
    !Array.isArray(payload.files) ||
    payload.files.length > 10_000 ||
    (payload.has_more !== undefined && payload.has_more !== false) ||
    (payload.total !== undefined && payload.total !== payload.files.length) ||
    (payload.page !== undefined && payload.page !== 1)
  ) {
    throw new Error('Invalid quota inventory');
  }
  const accounts: InventoryAccount[] = [];
  const seen = new Set<string>();
  for (const file of payload.files) {
    if (!isRecord(file)) throw new Error('Invalid quota inventory');
    // Only `<name>.json` files are credentials. A listed `.lock` (or any other name) must neither
    // become an account nor make the whole inventory look malformed and block retirement.
    if (typeof file.name === 'string' && !file.name.endsWith('.json')) continue;
    const kind = file.provider ?? file.type;
    if (
      !boundedString(kind, 64) ||
      (file.provider !== undefined && file.type !== undefined && file.provider !== file.type)
    ) {
      throw new Error('Invalid quota inventory');
    }
    // A credential is always its runtime provider, the id /credentials and quota fetch report and
    // ProxD catalogues every credential under; its login entry never changes which account it is.
    if (kind !== provider) continue;
    if (
      !boundedString(file.auth_index, 256) ||
      !boundedString(file.name, 1024) ||
      typeof file.disabled !== 'boolean' ||
      (file.email !== undefined && file.email !== null && !boundedString(file.email, 1024)) ||
      seen.has(file.auth_index)
    ) {
      throw new Error('Invalid quota inventory');
    }
    seen.add(file.auth_index);
    const id = legacyAccountId(provider, file.auth_index);
    accounts.push({
      authIndex: file.auth_index,
      chatgptAccountId:
        isRecord(file.id_token) && boundedString(file.id_token.chatgpt_account_id, 256)
          ? file.id_token.chatgpt_account_id
          : null,
      signInPlan:
        isRecord(file.id_token) && boundedString(file.id_token.plan_type, 64)
          ? file.id_token.plan_type
          : null,
      signedInAt: boundedString(file.adopted_at, 64) ? file.adopted_at : null,
      // Sign-in required takes precedence over a block in ProxD's recovery stage.
      quotaBlocked:
        file.requires_sign_in !== true && typeof file.quota_blocked === 'boolean'
          ? file.quota_blocked
          : null,
      servedAtMs:
        file.requires_sign_in !== true && boundedString(file.last_inference_verified_at, 64)
          ? Date.parse(file.last_inference_verified_at) || null
          : null,
      account: {
        id,
        provider,
        name: file.name,
        email: file.email ?? null,
        disabled: file.disabled,
        retired: false,
        lastSeenAtMs: nowMs,
        lastErrorAtMs: null,
      },
    });
  }
  return accounts;
}

/** Antigravity's quota summary as windows; rejects malformed payloads via the shared decoder. */
function antigravityWindows(body: unknown) {
  const payload = parseAntigravityPayload(body);
  if (!payload) throw new Error('Invalid quota response');
  const { windows, valid } = decodeAntigravityQuotaWindows(payload);
  if (!valid) throw new Error('Invalid quota response');
  return windows;
}

function usageWindows(provider: 'claude' | 'codex', body: unknown) {
  const parsed =
    provider === 'claude'
      ? { provider: 'claude' as const, payload: parseClaudeUsagePayload(body) }
      : { provider: 'codex' as const, payload: parseCodexUsagePayload(body) };
  if (!isRecord(parsed.payload)) throw new Error('Invalid quota response');
  const payload: Record<string, unknown> = parsed.payload;
  // Parsers intentionally accept broad JSON for the UI. Validate its envelope before building.
  const keys =
    provider === 'claude'
      ? [...CLAUDE_USAGE_WINDOW_KEYS.map(({ key }) => key), 'limits']
      : [
          'rate_limit',
          'rateLimit',
          'code_review_rate_limit',
          'codeReviewRateLimit',
          'additional_rate_limits',
          'additionalRateLimits',
        ];
  if (!keys.some((key) => Object.prototype.hasOwnProperty.call(payload, key))) {
    throw new Error('Invalid quota response');
  }
  for (const key of keys) {
    const value = payload[key];
    if (value === undefined || value === null) continue;
    const arrayField =
      key === 'limits' || key === 'additional_rate_limits' || key === 'additionalRateLimits';
    if (arrayField ? !Array.isArray(value) : !isRecord(value)) {
      throw new Error('Invalid quota response');
    }
  }
  // A missing five-hour window is proof only when the provider's slot is absent or null: the
  // builders skip any falsy window, so `false`, `0` or `""` there would pass as "no such limit".
  if (provider === 'codex') {
    for (const key of ['rate_limit', 'rateLimit']) {
      const limit = payload[key];
      if (!isRecord(limit)) continue;
      for (const slot of [
        'primary_window',
        'primaryWindow',
        'secondary_window',
        'secondaryWindow',
      ]) {
        const window = limit[slot];
        if (window !== undefined && window !== null && !isRecord(window)) {
          throw new Error('Invalid quota response');
        }
      }
    }
  }
  return parsed.provider === 'claude'
    ? buildClaudeQuotaWindows(parsed.payload, label)
    : buildCodexQuotaWindows(parsed.payload, label);
}

/** ECMAScript Date range limit (±8.64e15 ms); values past it produce Invalid Date / RangeError. */
const MAX_JS_DATE_MS = 8_640_000_000_000_000;

function validResetAtMs(value: number | null | undefined): boolean {
  return (
    value === null ||
    value === undefined ||
    (Number.isSafeInteger(value) && Math.abs(value) <= MAX_JS_DATE_MS)
  );
}

/** Extracts the payload body from a successful management `/requests/api-call` response. */
function quotaResponseBody(response: unknown): string | Record<string, unknown> | null {
  return isRecord(response) &&
    response.status_code === 200 &&
    (typeof response.body === 'string' || isRecord(response.body))
    ? response.body
    : null;
}

export function quotaSamples(
  provider: BuiltInPoolProviderId,
  accountId: string,
  body: unknown,
  observedAtMs: number
): { samples: QuotaSample[]; windows: AccountQuotaWindow[] } {
  const windows =
    provider === 'antigravity' ? antigravityWindows(body) : usageWindows(provider, body);
  const samples: QuotaSample[] = [];
  for (const entry of windows) {
    const resetAtMs = entry.resetAtMs ?? null;
    if (!validResetAtMs(resetAtMs)) throw new Error('Invalid quota response');
    const window = laneOf(provider, entry.id);
    if (window !== 'five-hour' && window !== 'weekly') continue;
    const periodHours = entry.periodHours ?? null;
    if (
      samples.some((sample) => sample.window === window) ||
      entry.usedPercent === null ||
      !Number.isFinite(entry.usedPercent) ||
      entry.usedPercent < 0 ||
      entry.usedPercent > 100 ||
      (periodHours !== null && (!Number.isFinite(periodHours) || periodHours <= 0))
    ) {
      throw new Error('Invalid quota response');
    }
    samples.push({
      accountId,
      window,
      observedAtMs,
      remainingPercent: 100 - entry.usedPercent,
      resetAtMs,
      periodHours,
    });
  }
  // Explicit missing observations supersede earlier balances without inventing zero usage.
  for (const window of ['weekly', 'five-hour'] as const) {
    if (!samples.some((sample) => sample.window === window)) {
      samples.push({
        accountId,
        window,
        observedAtMs,
        remainingPercent: null,
        resetAtMs: null,
        periodHours: null,
      });
    }
  }
  return {
    samples,
    windows: windows.map((entry) => ({
      id: entry.id,
      labelKey: entry.labelKey ?? entry.label,
      ...('labelParams' in entry && entry.labelParams
        ? { labelParams: entry.labelParams as Record<string, string | number> }
        : {}),
      remainingPercent:
        entry.usedPercent !== null && Number.isFinite(entry.usedPercent)
          ? Math.min(100, Math.max(0, 100 - entry.usedPercent))
          : null,
      resetAtMs: entry.resetAtMs ?? null,
      periodHours: entry.periodHours ?? null,
    })),
  };
}

/**
 * Log detail for a failed poll: numeric status, retry-after seconds and header names only, so
 * upstream bodies, header values and identities never reach the log.
 */
function failureDetail(response: unknown): string {
  const status =
    isRecord(response) && typeof response.status_code === 'number'
      ? response.status_code
      : 'no-status';
  const headers = isRecord(response) && isRecord(response.header) ? response.header : {};
  const names = Object.keys(headers)
    .filter((name) => /^[A-Za-z0-9-]+$/.test(name))
    .map((name) => name.toLowerCase())
    .sort();
  const retry = Object.entries(headers).find(([name]) => name.toLowerCase() === 'retry-after')?.[1];
  const seconds =
    Array.isArray(retry) && /^\d{1,6}$/.test(String(retry[0])) ? String(retry[0]) : 'none';
  return `${status} retry-after=${seconds} headers=${names.join(',') || 'none'}`;
}

/**
 * How long a 429 asks the caller to wait (its Retry-After, in seconds or as a date), in ms; null
 * for any other answer or one without a readable Retry-After.
 */
export function retryAfterMs(response: unknown, nowMs: number): number | null {
  if (!isRecord(response) || response.status_code !== 429 || !isRecord(response.header))
    return null;
  const value = Object.entries(response.header).find(
    ([name]) => name.toLowerCase() === 'retry-after'
  )?.[1];
  const text = String(Array.isArray(value) ? value[0] : (value ?? '')).trim();
  if (/^\d{1,6}$/.test(text)) return Number(text) * 1000;
  const date = /[a-z]/i.test(text) ? Date.parse(text) : NaN;
  return Number.isFinite(date) && date > nowMs ? date - nowMs : null;
}

/** The provider turned the account itself away, rather than asking for a slower pace or failing. */
function isRefusal(response: unknown): boolean {
  return isRecord(response) && [401, 402, 403].includes(Number(response.status_code));
}

/** Enumerates each instance once, then collects supported read-only quota observations. */
export class QuotaCollector {
  private collectionSources: readonly CollectionSource[] = [];
  private appliedRevision: string | undefined;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private inFlight: Promise<void> | null = null;
  private readonly accountFlights = new Map<string, Promise<boolean>>();
  private readonly accountControllers = new Set<AbortController>();
  private readonly accountAttempts = new Map<string, number>();
  private lastAttemptAtMs: number | null = null;
  private lastRefresh: number | null = null;
  private nextRefresh: number;
  private currentIssues: PoolDashboard['issues'] = [];
  private readonly profileAttempts = new Map<string, number>();
  private readonly billingAttempts = new Map<string, number>();
  /** The plan each account's sign-in named at the last inventory read (`signInPlan`). */
  private readonly signInPlans = new Map<string, string>();
  /** When each account's login was made, at the last inventory read (`signedInAt`). */
  private readonly signedInAt = new Map<string, string | null>();
  private readonly quotaBlocked = new Set<string>();
  private readonly latestBilling = new Map<string, AccountBilling>();
  private readonly latestWindows = new Map<string, AccountQuotaWindow[]>();
  /** Each account's last pool samples, compared with the next poll's (`planChangeSuspected`). */
  private readonly latestPoolSamples = new Map<string, QuotaSample[]>();
  /**
   * Accounts whose readings suggested a plan change that no plan read has followed yet, with the
   * earliest such reading: the next eligible poll reads the plan, and a change starts there.
   */
  private readonly suspectedPlanChanges = new Map<string, number>();
  /** Claude's extra usage and dollar balances from the usage payload; memory-only, never pooled. */
  private readonly latestBalances = new Map<
    string,
    Pick<ClaudeUsageSnapshot, 'extraUsage' | 'dollarWindows'>
  >();
  /** Codex credit balance and unlimited flag from the usage payload; memory-only, never pooled. */
  private readonly latestCredits = new Map<
    string,
    { balance: string | null; unlimited: boolean }
  >();
  private readonly latestReadingAt = new Map<string, number>();
  private readonly latestDiscoveredPlanLabels = new Map<string, string>();
  /** Reset claims in progress, so a full collection starts only after them like after a poll. */
  private readonly claimFlights = new Set<Promise<unknown>>();
  private readonly latestResets = new Map<string, AccountResets>();
  /** Claude's reset grants (the usage reply's `cedar_ember` block) from each account's last read. */
  private readonly latestGrantStatus = new Map<string, AnthropicResetGrantStatus>();
  /**
   * Accounts whose usage read was answered 429 with a Retry-After: nothing reads them again before
   * that time, neither a collection, a targeted refresh nor a reset claim's check.
   */
  private readonly rateLimitedUntil = new Map<string, number>();
  /**
   * Accounts whose usage read the provider refused (401, 402 or 403) since their last good one:
   * when, until a recovery is acted on, and when one last was.
   */
  private readonly refusals = new Map<
    string,
    { refusedAtMs: number | null; recoveredAtMs: number | null }
  >();
  /**
   * Each Claude account's last usage request, by any path (`CLAUDE_READ_SPACING_MS`): when, its
   * place in `claudeReadCount`'s order (0 when restored after a restart), and whether it was read.
   */
  private readonly claudeReads = new Map<string, { atMs: number; seq: number; ok: boolean }>();
  private claudeReadCount = 0;
  /** `claudeReadCount` when a claim dropped the grants: older reads must not restore them. */
  private readonly grantsDroppedAt = new Map<string, number>();
  private readonly resetCreditAttempts = new Map<string, number>();
  /**
   * Fully used Claude accounts: a full collection skips each until `checkAtMs` (30 minutes after
   * its last read) unless `resumeAtMs`, when one of its windows resets, comes first. `failed`: that
   * last read failed, so its issue stays raised while the account is skipped. `readAfterSeq`
   * requests a read after a reset, sign-in or hub recovery. An older read still in flight
   * cannot satisfy it, even when both started in the same millisecond.
   */
  private readonly exhaustedPolls = new Map<
    string,
    { resumeAtMs: number; checkAtMs: number; failed?: boolean; readAfterSeq?: number }
  >();
  /** Codex credit expiries from the details endpoint, keyed by account, with the count they list. */
  private readonly latestResetCredits = new Map<string, { expiries: number[]; atMs: number }>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private controller: AbortController | null = null;
  private readonly sleep: (ms: number) => Promise<void>;
  /** Per source: the last inventory read started, and the newest one whose result was applied. */
  private readonly inventorySeq = new Map<string, number>();
  private readonly appliedInventorySeq = new Map<string, number>();
  private readonly appliedCatalogSeq = new Map<string, number>();
  private readonly inventoryStates = new Map<string, InventorySourceState>();
  private syncedAtMs: number | null = null;
  private syncRunning: Promise<void> | null = null;
  private syncQueued: {
    scopes: Map<string | undefined, Set<string>>;
    promise: Promise<InventorySync>;
  } | null = null;
  private lastSyncStartedAtMs: number | null = null;
  private syncController = new AbortController();
  private readonly retiredNames = new Map<
    string,
    { name: string; provider: PoolProviderId; source: CollectionSource; atMs: number }
  >();
  /** In-flight polls per account, so removing an account can abort them. */
  private readonly pollControllers = new Map<string, Set<AbortController>>();
  private readonly agySnapshotPath: string | null;
  private agyTimer: ReturnType<typeof setInterval> | null = null;
  private agyInFlight: Promise<boolean> | null = null;
  private agyState: {
    instanceId: string;
    sourceLabel: string;
    accountId: string;
    observedAtMs: number;
    mtimeMs: number;
    active: boolean;
  } | null = null;

  constructor(
    private readonly store: QuotaStore,
    options: CollectorOptions
  ) {
    this.agySnapshotPath = options.agySnapshotPath ?? null;
    if ('sources' in options) {
      if (
        options.sources.some((source) => !source.instanceId) ||
        new Set(options.sources.map((source) => source.instanceId)).size !== options.sources.length
      )
        throw new Error('Duplicate quota source');
      this.applySources(options.sources, options.revision);
    } else {
      if (!options.fetcher) throw new Error('Legacy quota injection requires a fetcher');
      const manifest = options.origins
        ? undefined
        : loadSourceManifest(
            new URL('../../deploy/provider-sources.json', import.meta.url).pathname
          ).manifest;
      this.collectionSources = LEGACY_SOURCE_MAPPING.map(({ provider, instanceId }) => {
        const upstreamOrigin =
          options.origins?.[provider] ??
          manifest?.sources.find((source) => source.instanceId === instanceId)?.upstreamOrigin;
        if (!upstreamOrigin) throw new Error('Missing injected quota source');
        return {
          label: provider,
          upstreamOrigin,
          managementKeyFile: options.keyFile,
          providers: [provider],
        };
      });
    }
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.nextRefresh = this.now();
    this.restoreClaudeReads();
  }

  /**
   * After a restart, a Claude account's last stored read (its newest reading or failure) still
   * spaces the next one, and fully used accounts (from their newest stored reading) keep the
   * longer staleness. The first collection the spacing allows still reads them: what is held only
   * in memory (resets, extra usage) is empty until then, and only a live read can say whether
   * extra usage is open. If that read fails, the account waits for its next 30-minute check.
   */
  private restoreClaudeReads(): void {
    const claude = new Map(
      this.store
        .listAccounts()
        .filter((account) => account.provider === 'claude' && !account.retired)
        .map((account) => [account.id, account])
    );
    const newest = new Map<string, QuotaSample[]>();
    for (const sample of this.store.latestSamples()) {
      if (claude.has(sample.accountId))
        newest.set(sample.accountId, [...(newest.get(sample.accountId) ?? []), sample]);
    }
    for (const [accountId, account] of claude) {
      const samples = newest.get(accountId) ?? [];
      const observedAtMs = Math.max(...samples.map((sample) => sample.observedAtMs));
      const atMs = Math.max(observedAtMs, account.lastErrorAtMs ?? -Infinity);
      if (atMs > -Infinity) this.claudeReads.set(accountId, { atMs, seq: 0, ok: true });
      // Only one reading's samples: a window last read earlier says nothing about this one.
      const reading = samples.filter((sample) => sample.observedAtMs === observedAtMs);
      const resumeAtMs = reading.length ? exhaustedReadAtMs(reading, this.now()) : null;
      if (resumeAtMs !== null)
        this.exhaustedPolls.set(accountId, { resumeAtMs, checkAtMs: this.now() });
    }
  }

  get revision(): string | undefined {
    return this.appliedRevision;
  }

  /** Admit validated sources for the next read. Existing source bindings remain pinned. */
  applySources(sources: readonly DeploymentSource[], revision: string): void {
    const seen = new Set(this.collectionSources.map((source) => source.instanceId));
    const additions: CollectionSource[] = [];
    for (const source of sources) {
      if (seen.has(source.instanceId)) continue;
      seen.add(source.instanceId);
      additions.push(collectionSource(source));
    }
    // Removals and edits wait for a restart, so a revision that adds nothing is not applied.
    if (!additions.length) return;
    this.collectionSources = [...this.collectionSources, ...additions];
    this.appliedRevision = revision;
  }

  get refreshing(): boolean {
    return this.inFlight !== null;
  }
  get lastRefreshAtMs(): number | null {
    return this.lastRefresh;
  }
  get nextRefreshAtMs(): number {
    return this.nextRefresh;
  }
  get issues(): PoolDashboard['issues'] {
    // Providers are collected concurrently; report issues in a stable order, not completion order.
    return this.currentIssues
      .map((issue) => ({ ...issue }))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  /** In memory only: refilled by the next collection after a restart. */
  get windows(): ReadonlyMap<string, readonly AccountQuotaWindow[]> {
    return this.latestWindows;
  }
  get observedAt(): ReadonlyMap<string, number> {
    return this.latestReadingAt;
  }
  get discoveredPlanLabels(): ReadonlyMap<string, string> {
    return this.latestDiscoveredPlanLabels;
  }
  /** Accounts read every 30 minutes because their last reading was fully used. */
  get exhausted(): ReadonlySet<string> {
    // Past the reset its 0% window was waiting for, the account can spend again: it gets the
    // usual staleness even while the read at that reset has not succeeded yet.
    const nowMs = this.now();
    return new Set(
      [...this.exhaustedPolls].filter(([, poll]) => poll.resumeAtMs > nowMs).map(([id]) => id)
    );
  }
  /** In memory only: refilled by the next successful reset reading. */
  get resets(): ReadonlyMap<string, AccountResets> {
    return this.latestResets;
  }
  get billing(): ReadonlyMap<string, AccountBilling> {
    return this.latestBilling;
  }
  /** In memory only: refilled by the next Claude reading after a restart. */
  get balances(): ReadonlyMap<string, Pick<ClaudeUsageSnapshot, 'extraUsage' | 'dollarWindows'>> {
    return this.latestBalances;
  }
  /** In memory only: refilled by the next Codex reading after a restart. */
  get credits(): ReadonlyMap<string, { balance: string | null; unlimited: boolean }> {
    return this.latestCredits;
  }
  /**
   * When a targeted read of this account may next run, if the 20 s floor, a Claude account's read
   * spacing or a 429's Retry-After holds it back; null when nothing does (or not an account the
   * collector knows).
   */
  accountRetryAtMs(requestedId: string): number | null {
    const account = this.store
      .listAccounts()
      .find((entry) => entry.id === requestedId || entry.sourceAccountId === requestedId);
    // A read in flight is not a floor: its caller gets that read's own result.
    if (!account || this.accountFlights.has(account.id)) return null;
    const retryAt = Math.max(
      this.floorUntil(account.id),
      this.rateLimitedUntil.get(account.id) ?? -Infinity
    );
    return retryAt > this.now() ? retryAt : null;
  }

  /** The 20 s targeted-read floor, or a Claude account's read spacing if that ends later. */
  private floorUntil(accountId: string): number {
    const attempt = this.accountAttempts.get(accountId);
    return Math.max(
      attempt === undefined ? -Infinity : attempt + ACCOUNT_REFRESH_FLOOR_MS,
      this.claudeSpacedUntil(accountId)
    );
  }

  /** Until when another usage read of this Claude account would follow its last one too closely. */
  private claudeSpacedUntil(accountId: string): number {
    const read = this.claudeReads.get(accountId);
    return read === undefined ? -Infinity : read.atMs + CLAUDE_READ_SPACING_MS;
  }

  /**
   * Forgets the account's held reset grants: a claim may have spent one, so until a read after it
   * the claim dialog and the next claim's check must not use them.
   */
  dropGrantStatus(accountId: string): void {
    this.latestGrantStatus.delete(accountId);
    this.grantsDroppedAt.set(accountId, this.claudeReadCount);
  }

  /** Until when the provider asked not to read this account (a 429's Retry-After); null if not. */
  rateLimitedUntilMs(accountId: string): number | null {
    const until = this.rateLimitedUntil.get(accountId);
    return until !== undefined && until > this.now() ? until : null;
  }

  /**
   * The account's Claude reset grants from its last read, while that read is current (as the
   * dashboard counts it: `STALE_MS`, or `EXHAUSTED_STALE_MS` while it is read every 30 minutes).
   */
  grantStatus(
    accountId: string
  ): { status: AnthropicResetGrantStatus; observedAtMs: number } | null {
    const status = this.latestGrantStatus.get(accountId);
    const observedAtMs = this.latestReadingAt.get(accountId);
    if (!status || observedAtMs === undefined) return null;
    const nowMs = this.now();
    // A window that reset since changed what the grants allow (e.g. no longer at its limit).
    const resetSince = this.latestWindows
      .get(accountId)
      ?.some(
        ({ resetAtMs }) => resetAtMs != null && resetAtMs > observedAtMs && resetAtMs <= nowMs
      );
    const currentMs = this.exhausted.has(accountId) ? EXHAUSTED_STALE_MS : STALE_MS;
    return !resetSince && nowMs - observedAtMs <= currentMs ? { status, observedAtMs } : null;
  }
  get sources(): QuotaSourceView[] | undefined {
    if (this.revision === undefined) return undefined;
    const views: QuotaSourceView[] = this.collectionSources.map((source) => ({
      instanceId: source.instanceId!,
      sourceLabel: source.label,
      providers: source.providers,
    }));
    if (
      this.agyState?.active &&
      !views.some((source) => source.instanceId === this.agyState!.instanceId)
    ) {
      views.push({
        instanceId: this.agyState.instanceId,
        sourceLabel: this.agyState.sourceLabel,
        providers: ['antigravity'],
      });
    }
    return views;
  }

  /** Per instance and provider: whether the last inventory read succeeded. */
  get inventorySources(): InventorySourceStatus[] {
    return this.collectionSources.flatMap((source) =>
      source.instanceId === undefined
        ? []
        : this.inventoryProviders(source).map((provider) => ({
            instanceId: source.instanceId!,
            provider,
            state: this.inventoryStates.get(this.stateKey(source, provider)) ?? 'unavailable',
          }))
    );
  }

  private inventoryProviders(source: CollectionSource): readonly PoolProviderId[] {
    if (!source.instanceId) return source.providers;
    return [
      ...source.providers,
      ...this.store
        .listProviderCatalog(source.instanceId)
        .filter((entry) => !isBuiltInPoolProvider(entry.provider))
        .map((entry) => entry.provider),
    ];
  }
  /** When the last inventory read finished, whether or not it succeeded. */
  get inventorySyncedAtMs(): number | null {
    return this.syncedAtMs;
  }

  /**
   * Re-reads every source's credential list and applies it, without touching provider usage APIs
   * and outside the manual-refresh limit. Single flight: a call during a read waits for it and then
   * gets one fresh read of its own (the read in flight may have started before the caller's
   * change). Reads start at least a second apart. A failed or malformed read retires nothing.
   * `deletedNames` are credential file names the user deleted; matching accounts that the fresh
   * inventory confirms are gone are purged immediately instead of after the grace period.
   */
  syncInventory(
    options: { deletedNames?: readonly string[]; instanceId?: string } = {}
  ): Promise<InventorySync> {
    const names = options.deletedNames ?? [];
    if (!this.syncRunning) return this.startSync(new Map([[options.instanceId, new Set(names)]]));
    if (!this.syncQueued) {
      const queued = {
        scopes: new Map<string | undefined, Set<string>>(),
        promise: undefined as unknown as Promise<InventorySync>,
      };
      queued.promise = this.syncRunning.then(() => {
        this.syncQueued = null;
        return this.startSync(queued.scopes);
      });
      this.syncQueued = queued;
    }
    const scoped = this.syncQueued.scopes.get(options.instanceId) ?? new Set<string>();
    for (const name of names) scoped.add(name);
    this.syncQueued.scopes.set(options.instanceId, scoped);
    return this.syncQueued.promise;
  }

  private startSync(scopes: DeleteScopes): Promise<InventorySync> {
    const run = this.runSync(scopes);
    const settled: Promise<void> = run
      .then(
        () => undefined,
        () => undefined
      )
      .then(() => {
        if (this.syncRunning === settled) this.syncRunning = null;
      });
    this.syncRunning = settled;
    return run;
  }

  private async runSync(scopes: DeleteScopes): Promise<InventorySync> {
    if (this.lastSyncStartedAtMs !== null) {
      const wait = this.lastSyncStartedAtMs + SYNC_FLOOR_MS - this.now();
      if (wait > 0) await this.sleep(wait);
    }
    this.lastSyncStartedAtMs = this.now();
    const signal = this.syncController.signal;
    const change: InventorySync = { added: [], removed: [], purged: [], reread: [] };
    const fresh = new Set<string>();
    await Promise.all(
      this.collectionSources.map(async (source) => {
        const seq = this.startInventoryRead(source);
        let read: Awaited<ReturnType<QuotaCollector['readInventory']>>;
        try {
          read = await this.readInventory(source, signal, { seq });
        } catch {
          if (!signal.aborted) this.markInventoryUnavailable(source, seq);
          return;
        }
        if (signal.aborted) return;
        const applied = this.applyInventory(
          source,
          read,
          seq,
          deletionNames(scopes, source.instanceId)
        );
        if (!applied) return;
        applied.confirmed.forEach((provider) => fresh.add(this.stateKey(source, provider)));
        change.added.push(...applied.change.added);
        change.removed.push(...applied.change.removed);
        change.purged.push(...applied.change.purged);
        change.reread.push(...applied.change.reread);
      })
    );
    // Accounts an earlier read already retired, whose names are no longer on disk. Purged only
    // when this sync read their own source fresh, like a purge on the read itself.
    const nowMs = this.now();
    const late = [...this.retiredNames]
      .filter(([, remembered]) => {
        return (
          fresh.has(this.stateKey(remembered.source, remembered.provider)) &&
          deletionNames(scopes, remembered.source.instanceId)?.has(remembered.name) &&
          nowMs - remembered.atMs <= RETIRED_NAME_MEMORY_MS
        );
      })
      .map(([accountId]) => accountId);
    if (late.length) {
      const purged = this.store.purgeRetired(late);
      for (const accountId of late) this.retiredNames.delete(accountId);
      this.forget(purged);
      change.purged.push(...purged);
    }
    this.syncedAtMs = this.now();
    return change;
  }

  /** Clears every per-account memory of these accounts and aborts their in-flight polls. */
  forget(accountIds: readonly string[]): void {
    for (const id of accountIds) {
      this.accountAttempts.delete(id);
      this.profileAttempts.delete(id);
      this.billingAttempts.delete(id);
      this.signInPlans.delete(id);
      this.signedInAt.delete(id);
      this.quotaBlocked.delete(id);
      this.latestBilling.delete(id);
      this.latestWindows.delete(id);
      this.latestPoolSamples.delete(id);
      this.suspectedPlanChanges.delete(id);
      this.latestBalances.delete(id);
      this.latestCredits.delete(id);
      this.latestReadingAt.delete(id);
      this.latestDiscoveredPlanLabels.delete(id);
      this.latestResets.delete(id);
      this.latestGrantStatus.delete(id);
      this.rateLimitedUntil.delete(id);
      this.refusals.delete(id);
      this.claudeReads.delete(id);
      this.grantsDroppedAt.delete(id);
      this.resetCreditAttempts.delete(id);
      this.latestResetCredits.delete(id);
      this.exhaustedPolls.delete(id);
      this.pollControllers.get(id)?.forEach((controller) => controller.abort());
      this.pollControllers.delete(id);
    }
  }

  /**
   * One targeted poll for each account a sync found new or worth re-reading, one after another so
   * a bulk upload cannot burst the provider's usage endpoint. Separate from the inventory sync,
   * which never calls a usage API.
   */
  async pollAdded(accountIds: readonly string[]): Promise<void> {
    for (const id of accountIds) {
      // A read already in flight may use the login that was just replaced: it is not this one.
      await this.accountFlights.get(id)?.catch(() => false);
      await this.refreshAccount(id).catch(() => false);
    }
  }

  /**
   * The account was signed in again. What held its old login back says nothing about the new one:
   * a 429's wait goes with the login it was given to (Anthropic answers a new login while the old
   * one's hour still runs). A read still in flight with the old login is dropped, so its late
   * answer cannot hold the new one.
   */
  private releaseHolds(accountId: string): void {
    this.pollControllers.get(accountId)?.forEach((controller) => controller.abort());
    this.rateLimitedUntil.delete(accountId);
    this.refusals.delete(accountId);
    this.accountAttempts.delete(accountId);
    this.claudeReads.delete(accountId);
    const exhausted = this.exhaustedPolls.get(accountId);
    if (exhausted) exhausted.readAfterSeq = this.claudeReadCount;
  }

  /**
   * Whether the hub has served this account since the provider refused its usage read (a lapsed
   * payment, say). If so, ends the wait a 429 gave the refused account: it can outlast the refusal
   * by an hour. Read spacing stays, and so does a wait that no refusal came before.
   */
  private takeRecovery(accountId: string, servedAtMs: number | null): boolean {
    const refusal = this.refusals.get(accountId);
    if (!refusal || refusal.refusedAtMs === null || servedAtMs === null) return false;
    const nowMs = this.now();
    if (
      servedAtMs <= refusal.refusedAtMs ||
      (refusal.recoveredAtMs !== null && nowMs - refusal.recoveredAtMs < RECOVERY_INTERVAL_MS) ||
      // A read now would be refused by the spacing, or is running with an answer from before the
      // recovery: the next sync takes it.
      this.floorUntil(accountId) > nowMs ||
      this.pollControllers.has(accountId)
    ) {
      return false;
    }
    this.refusals.set(accountId, { refusedAtMs: null, recoveredAtMs: nowMs });
    this.rateLimitedUntil.delete(accountId);
    const exhausted = this.exhaustedPolls.get(accountId);
    if (exhausted) exhausted.readAfterSeq = this.claudeReadCount;
    return true;
  }

  /** Drops a source's failed-read issue once none of its accounts of that provider still fails. */
  private settleQuotaIssue(source: CollectionSource, provider: PoolProviderId): void {
    const failing = this.store
      .listAccounts()
      .some(
        (account) =>
          account.instanceId === source.instanceId &&
          account.provider === provider &&
          !account.retired &&
          !account.disabled &&
          account.lastErrorAtMs !== null
      );
    if (failing) return;
    this.currentIssues = this.currentIssues.filter(
      (issue) =>
        issue.instanceId !== source.instanceId ||
        issue.provider !== provider ||
        issue.code !== 'quota-unavailable'
    );
  }

  refresh(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const nowMs = this.now();
    if (
      this.lastAttemptAtMs !== null &&
      nowMs - this.lastAttemptAtMs < MANUAL_REFRESH_INTERVAL_MS
    ) {
      return Promise.resolve();
    }
    this.lastAttemptAtMs = nowMs;
    this.nextRefresh = nowMs + REFRESH_INTERVAL_MS;
    this.controller = new AbortController();
    const pendingAccounts = [...this.accountFlights.values(), ...this.claimFlights];
    const signal = this.controller.signal;
    this.inFlight = Promise.allSettled(pendingAccounts)
      .then(() => this.collect(signal))
      .catch(() => {
        if (!this.currentIssues.length) {
          for (const source of this.collectionSources) {
            for (const provider of source.providers)
              this.addIssue(source, provider, 'quota-unavailable');
          }
        }
        // Never propagate fetch, filesystem, or SQLite messages containing upstream data.
        throw new Error('Quota refresh failed');
      })
      .finally(() => {
        this.lastRefresh = this.now();
        this.nextRefresh = this.lastRefresh + REFRESH_INTERVAL_MS;
        this.inFlight = null;
        this.controller = null;
        if (this.running) this.schedule();
      });
    return this.inFlight;
  }

  /** What is held in memory for one account: its windows and reset counts, null before a poll. */
  reading(accountId: string): ResetReading | null {
    const windows = this.latestWindows.get(accountId);
    const observedAtMs = this.latestReadingAt.get(accountId);
    if (!windows || observedAtMs === undefined) return null;
    const resets = this.latestResets.get(accountId);
    return {
      observedAtMs,
      windows: windows.map(({ id, remainingPercent, resetAtMs }) => ({
        id,
        remainingPercent,
        resetAtMs,
      })),
      resets: resets
        ? { available: resets.available, usable: resets.usable, blocker: resets.blocker }
        : null,
    };
  }

  /**
   * Runs `use` against one live account of its validated source, serialized with collection like a
   * targeted refresh: it starts after a full collection in flight, and a new one waits for it.
   * Returns null when the account is not live and enabled. A failed inventory read throws.
   */
  async withManagedAccount<T>(
    accountId: string,
    use: (account: ManagedAccount) => Promise<T>
  ): Promise<T | null> {
    const live = this.liveAccount(accountId);
    if (!live) return null;
    const { stored, source } = live;
    // Not tied to stop(): a user's claim that is already on its way is let finish.
    const signal = new AbortController().signal;
    const flight = (async () => {
      await this.inFlight?.catch(() => {});
      const found = await this.inventoryEntry(source, stored, signal);
      if (!found) return null;
      const { key, entry } = found;
      const post = (path: string, body: Record<string, unknown>, timeoutMs?: number) =>
        this.request(source, path.replace(/^\//, ''), key, signal, body, timeoutMs);
      return use({
        provider: stored.provider,
        authIndex: entry.authIndex,
        chatgptAccountId: entry.chatgptAccountId,
        api: buildApiCallApi({
          post: async <R>(path: string, body?: unknown, config?: { timeout?: number }) =>
            (await post(path, body as Record<string, unknown>, config?.timeout)) as R,
        }),
        post: (path, body) => post(path, body),
      });
    })();
    this.claimFlights.add(flight);
    try {
      return await flight;
    } finally {
      this.claimFlights.delete(flight);
    }
  }

  /** An enabled, live account and the source it belongs to; null otherwise. */
  private liveAccount(accountId: string) {
    const stored = this.store.listAccounts().find((account) => account.id === accountId);
    if (!stored || stored.disabled || stored.retired) return null;
    const source = this.collectionSources.find((entry) => entry.instanceId === stored.instanceId);
    return source ? { stored, source } : null;
  }

  /** Reads the source's credential list and finds this account's enabled entry in it. */
  private async inventoryEntry(
    source: CollectionSource,
    account: StoredAccount,
    signal: AbortSignal
  ) {
    const { key, groups } = await this.readInventory(source, signal, {
      discover: !isBuiltInPoolProvider(account.provider),
    });
    const entry = groups
      .filter((group) => group.poll && group.provider === account.provider)
      .flatMap((group) => group.accounts)
      .find(
        ({ authIndex }) =>
          this.store.accountIdFor(source.instanceId!, account.provider, authIndex) === account.id
      );
    return entry && !entry.account.disabled ? { key, entry } : null;
  }

  /**
   * `force` skips the 20-second floor and never adopts a poll already in flight (it may have read
   * the account before a claim was sent): it waits for that one, then reads again.
   */
  refreshAccount(requestedId: string, options: { force?: boolean } = {}): Promise<boolean> {
    // The stored id or the source-qualified one (`sourceAccountId`, which a browser can build
    // from a source and an auth index) name one account: one flight, one 20 s limit.
    const accountId =
      this.store
        .listAccounts()
        .find((account) => account.id === requestedId || account.sourceAccountId === requestedId)
        ?.id ?? requestedId;
    const existing = this.accountFlights.get(accountId);
    if (existing) {
      return options.force
        ? existing.catch(() => false).then(() => this.refreshAccount(accountId, options))
        : existing;
    }
    const live = this.liveAccount(accountId);
    if (!live) return Promise.resolve(false);
    const { stored, source } = live;
    if (this.rateLimitedUntilMs(accountId) !== null) {
      // The provider asked to wait: a claim's read is left to the first collection after that.
      const exhausted = options.force ? this.exhaustedPolls.get(accountId) : undefined;
      if (exhausted) exhausted.readAfterSeq = this.claudeReadCount;
      return Promise.resolve(false);
    }
    if (!options.force && this.floorUntil(accountId) > this.now()) return Promise.resolve(false);
    const requestedSeq = this.claudeReadCount;
    const fullCollection = this.inFlight;
    const controller = new AbortController();
    const signal = controller.signal;
    this.accountControllers.add(controller);
    const flight = (async () => {
      await fullCollection?.catch(() => {});
      if (signal.aborted) return false;
      // The collection it waited on may have read the account meanwhile: a 429 there holds this
      // read too, and a read it started after this one was asked for is this read.
      if (this.rateLimitedUntilMs(accountId) !== null) return false;
      const read = this.claudeReads.get(accountId);
      if (read && read.seq > requestedSeq) return read.ok;
      const current = this.store.listAccounts().find((account) => account.id === accountId);
      if (!current || current.disabled || current.retired) return false;
      this.accountAttempts.set(accountId, this.now());
      try {
        const found = await this.inventoryEntry(source, current, signal);
        if (!found) return false;
        const { key, entry } = found;
        const read = await this.pollAccount(
          current,
          entry.authIndex,
          source,
          key,
          signal,
          new Map([[accountId, current.planObservedAtMs ?? null]]),
          entry.chatgptAccountId,
          // A targeted read (the row's Refresh) re-reads the plan sooner, so a changed
          // subscription shows at once.
          TARGETED_PLAN_FLOOR_MS
        );
        // A collection rebuilds the issues itself; between two, a good read must not leave the
        // failure it recovered from on screen.
        if (read) this.settleQuotaIssue(source, stored.provider);
        return read;
      } catch {
        if (!signal.aborted) this.addIssue(source, stored.provider, 'quota-unavailable');
        return false;
      }
    })().finally(() => {
      this.accountFlights.delete(accountId);
      this.accountControllers.delete(controller);
      // Only a reset claim forces a read. A collection it waited on skipped the account; whatever
      // its own read brought (the provider can lag), the next collection reads it again. The entry
      // stays, so a failed read here keeps the longer staleness rather than showing an error.
      const exhausted = options.force ? this.exhaustedPolls.get(accountId) : undefined;
      if (exhausted) exhausted.readAfterSeq = this.claudeReadCount;
    });
    this.accountFlights.set(accountId, flight);
    return flight;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    // Scheduled failures remain visible through issues; manual callers receive the sanitized error.
    void this.refresh().catch(() => {});
    if (this.agySnapshotPath) {
      void this.ingestAgySnapshot().catch(() => {});
      this.agyTimer = setInterval(() => {
        void this.ingestAgySnapshot().catch(() => {});
      }, AGY_WATCH_INTERVAL_MS);
      this.agyTimer.unref?.();
    }
    if (!this.inFlight) this.schedule();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.agyTimer !== null) clearInterval(this.agyTimer);
    this.agyTimer = null;
    this.controller?.abort();
    this.accountControllers.forEach((controller) => controller.abort());
    this.syncController.abort();
    this.syncController = new AbortController();
  }

  /**
   * Read the local `agy` CLI snapshot file if configured. Applies fresh snapshots (`<= 30 min`)
   * onto the existing Antigravity account for that instance so history stays continuous, and marks
   * the account disabled again once 30 minutes pass without a fresh snapshot so Gemini drops out
   * of the combined "All" forecast instead of holding Claude/Codex stale.
   */
  /** Read-only snapshot, circuit-breaker state, and recent events for the local `agy` ingest. */
  async agyStatus(): Promise<AgyStatusSnapshot> {
    const nowMs = this.now();
    if (!this.agySnapshotPath) {
      return { snapshot: null, circuitBreaker: { open: false }, recentEvents: [] };
    }
    const dir = dirname(this.agySnapshotPath);
    const [circuitBreaker, recentEvents] = await Promise.all([
      readAgyStopFlag(join(dir, 'agy-usage.stopped')),
      readAgyRecentEvents(join(dir, 'agy-events.jsonl')),
    ]);
    return {
      snapshot: this.agyState
        ? {
            instanceId: this.agyState.instanceId,
            observedAtMs: this.agyState.observedAtMs,
            ageMs: Math.max(0, nowMs - this.agyState.observedAtMs),
            active: this.agyState.active,
          }
        : null,
      circuitBreaker,
      recentEvents,
    };
  }

  ingestAgySnapshot(): Promise<boolean> {
    if (!this.agySnapshotPath) return Promise.resolve(false);
    if (this.agyInFlight) return this.agyInFlight;
    const path = this.agySnapshotPath;
    const run = this.applyAgySnapshot(path).finally(() => {
      if (this.agyInFlight === run) this.agyInFlight = null;
    });
    this.agyInFlight = run;
    return run;
  }

  private resolveAgyAccount(instanceId: string): {
    target: StoredAccount;
    existingInInstance: StoredAccount[];
  } {
    const existingInInstance = this.store
      .listAccounts()
      .filter(
        (account) =>
          !account.retired &&
          account.provider === 'antigravity' &&
          account.instanceId === instanceId
      );
    if (existingInInstance.length === 1) {
      return { target: existingInInstance[0], existingInInstance };
    }
    const id = this.store.accountIdFor(instanceId, 'antigravity', 'agy-cli');
    const matched = existingInInstance.find((account) => account.id === id);
    if (matched) return { target: matched, existingInInstance };
    return {
      target: {
        id,
        instanceId,
        provider: 'antigravity',
        name: 'agy-cli',
        email: null,
        disabled: false,
        retired: false,
        lastSeenAtMs: this.now(),
        lastErrorAtMs: null,
      },
      existingInInstance,
    };
  }

  private disableAgyAccount(instanceId: string, accountId: string): void {
    const existingInInstance = this.store
      .listAccounts()
      .filter(
        (account) =>
          !account.retired &&
          account.provider === 'antigravity' &&
          account.instanceId === instanceId
      );
    const target = existingInInstance.find((account) => account.id === accountId);
    if (!target) return;
    if (!target.disabled) {
      const updated = existingInInstance.map((account) =>
        account.id === accountId ? { ...account, disabled: true } : account
      );
      this.store.recordInventory('antigravity', updated, target.lastSeenAtMs, instanceId);
    }
    this.latestWindows.delete(accountId);
  }

  private async applyAgySnapshot(path: string): Promise<boolean> {
    const nowMs = this.now();
    const read = await readAgySnapshotFile(path, nowMs);
    if (read.kind !== 'ok') {
      if (this.agyState?.active && nowMs - this.agyState.observedAtMs > AGY_ACTIVE_TTL_MS) {
        this.disableAgyAccount(this.agyState.instanceId, this.agyState.accountId);
        this.agyState = { ...this.agyState, active: false };
      }
      return false;
    }
    const { mtimeMs, snapshot } = read;
    const isActive = nowMs - snapshot.observedAtMs <= AGY_ACTIVE_TTL_MS;
    const { target, existingInInstance } = this.resolveAgyAccount(snapshot.instanceId);

    if (!isActive) {
      this.disableAgyAccount(snapshot.instanceId, target.id);
      this.agyState = {
        instanceId: snapshot.instanceId,
        sourceLabel: snapshot.sourceLabel,
        accountId: target.id,
        observedAtMs: snapshot.observedAtMs,
        mtimeMs,
        active: false,
      };
      return false;
    }

    if (
      this.agyState?.active &&
      this.agyState.accountId === target.id &&
      this.agyState.observedAtMs === snapshot.observedAtMs &&
      this.agyState.mtimeMs === mtimeMs
    ) {
      return false;
    }

    let samples: QuotaSample[];
    let windows: AccountQuotaWindow[];
    try {
      ({ samples, windows } = quotaSamples(
        'antigravity',
        target.id,
        snapshot.summaryPayload,
        snapshot.observedAtMs
      ));
    } catch {
      return false;
    }
    const hasFiveHour = samples.some(
      (sample) => sample.window === 'five-hour' && sample.remainingPercent !== null
    );
    const hasWeekly = samples.some(
      (sample) => sample.window === 'weekly' && sample.remainingPercent !== null
    );
    if (!hasFiveHour || !hasWeekly) return false;

    const activeAccount: StoredAccount = {
      ...target,
      instanceId: snapshot.instanceId,
      disabled: false,
      retired: false,
      lastSeenAtMs: snapshot.observedAtMs,
      lastErrorAtMs: null,
    };
    const nextInventory = existingInInstance.some((account) => account.id === target.id)
      ? existingInInstance.map((account) => (account.id === target.id ? activeAccount : account))
      : [...existingInInstance, activeAccount];
    this.store.recordInventory(
      'antigravity',
      nextInventory,
      snapshot.observedAtMs,
      snapshot.instanceId
    );
    this.store.recordSamples(samples);
    if (snapshot.plan && target.plan !== snapshot.plan) {
      this.store.recordPlan(target.id, snapshot.plan, snapshot.observedAtMs);
    }
    this.latestWindows.set(target.id, windows);
    this.latestReadingAt.set(target.id, snapshot.observedAtMs);
    this.agyState = {
      instanceId: snapshot.instanceId,
      sourceLabel: snapshot.sourceLabel,
      accountId: target.id,
      observedAtMs: snapshot.observedAtMs,
      mtimeMs,
      active: true,
    };
    return true;
  }

  private schedule(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(
      () => {
        this.timer = null;
        void this.refresh().catch(() => {});
        if (!this.inFlight && this.running) this.schedule();
      },
      Math.max(0, this.nextRefresh - this.now())
    );
    this.timer.unref?.();
  }

  /** Plan weight is best-effort: a failed lookup leaves the stored plan as it was. */
  private async recordPlan(
    account: { id: string; provider: BuiltInPoolProviderId },
    authIndex: string,
    source: CollectionSource,
    key: string,
    signal: AbortSignal,
    usageBody: unknown,
    storedPlans: Map<string, number | null>,
    planIntervalMs: number,
    readingAtMs: number | undefined
  ): Promise<void> {
    let plan: string | null = null;
    if (account.provider === 'codex') {
      plan = planFromCodexUsage(usageBody);
    } else {
      // Claude names the plan only in its profile, so it is asked separately, at most every
      // planIntervalMs.
      const observedAt = storedPlans.get(account.id) ?? null;
      const attemptedAt = this.profileAttempts.get(account.id) ?? null;
      const last = Math.max(observedAt ?? -Infinity, attemptedAt ?? -Infinity);
      if (this.profileAttempts.has(account.id) && this.now() - last < planIntervalMs) {
        // A downgrade can add an already exhausted window. Keep the pending plan check
        // on the short cadence even when the usage poll just switched to 30 minutes.
        const exhausted = this.exhaustedPolls.get(account.id);
        if (exhausted && this.suspectedPlanChanges.has(account.id))
          exhausted.checkAtMs = Math.min(exhausted.checkAtMs, last + planIntervalMs);
        return;
      }
      this.profileAttempts.set(account.id, this.now());
      this.suspectedPlanChanges.delete(account.id);
      try {
        const response = await this.request(source, 'requests/api-call', key, signal, {
          authIndex,
          method: 'GET',
          url: CLAUDE_PROFILE_URL,
          header: CLAUDE_REQUEST_HEADERS,
        });
        if (isRecord(response) && response.status_code === 200) {
          const billing = billingFromClaudeProfile(response.body);
          if (billing && !signal.aborted && this.store.isLive(account.id)) {
            this.latestBilling.set(account.id, billing);
          }
          plan = planFromClaudeProfile(response.body);
        }
      } catch {
        return;
      }
    }
    if (!plan || signal.aborted || !this.store.isLive(account.id)) return;
    try {
      // A change starts at this poll's reading, which the plan read confirms.
      this.store.recordPlan(account.id, plan, this.now(), readingAtMs ?? this.now());
    } catch {
      // The plan only weights points; keep the samples and try again next collection.
    }
  }

  private async recordCodexBilling(
    accountId: string,
    authIndex: string,
    chatgptAccountId: string | null,
    source: CollectionSource,
    key: string,
    signal: AbortSignal
  ): Promise<void> {
    if (!chatgptAccountId) return;
    const last = this.billingAttempts.get(accountId);
    if (last !== undefined && this.now() - last < BILLING_REFRESH_MS) return;
    this.billingAttempts.set(accountId, this.now());
    try {
      const response = await this.request(source, 'requests/api-call', key, signal, {
        authIndex,
        method: 'GET',
        url: `${CODEX_SUBSCRIPTION_URL}?account_id=${encodeURIComponent(chatgptAccountId)}`,
        header: { ...CODEX_REQUEST_HEADERS, 'Chatgpt-Account-Id': chatgptAccountId },
      });
      if (!signal.aborted && isRecord(response) && response.status_code === 200) {
        const billing = billingFromCodexSubscription(response.body);
        if (billing && this.store.isLive(accountId)) this.latestBilling.set(accountId, billing);
      }
    } catch {
      // Billing is best-effort. Retain the previous reading and the attempt gate.
    }
  }

  /** Fills in each held Codex credit's expiry when the usage reply only counted them. */
  private async recordCodexResetCredits(
    accountId: string,
    authIndex: string,
    chatgptAccountId: string | null,
    source: CollectionSource,
    key: string,
    signal: AbortSignal
  ): Promise<void> {
    const resets = this.latestResets.get(accountId);
    if (!resets || resets.available === 0 || (resets.expiries?.length ?? 0) >= resets.available)
      return;
    const cached = this.latestResetCredits.get(accountId);
    const fresh =
      cached !== undefined &&
      cached.expiries.length === resets.available &&
      this.now() - cached.atMs < RESET_CREDITS_REFRESH_MS;
    const last = this.resetCreditAttempts.get(accountId);
    if (!fresh && (last === undefined || this.now() - last >= RESET_CREDITS_RETRY_MS)) {
      this.resetCreditAttempts.set(accountId, this.now());
      try {
        const response = await this.request(source, 'requests/api-call', key, signal, {
          authIndex,
          method: 'GET',
          url: CODEX_RATE_LIMIT_RESET_CREDITS_URL,
          header: {
            ...CODEX_REQUEST_HEADERS,
            ...(chatgptAccountId ? { 'Chatgpt-Account-Id': chatgptAccountId } : {}),
            Accept: 'application/json',
            'OpenAI-Beta': 'codex-1',
            Originator: 'Codex Desktop',
          },
        });
        if (!signal.aborted && isRecord(response) && response.status_code === 200) {
          const summary = normalizeCodexResetCreditsPayload(response.body);
          if (!summary.invalidPayload && this.store.isLive(accountId))
            this.latestResetCredits.set(accountId, {
              expiries: codexCreditExpiries(summary.credits),
              atMs: this.now(),
            });
        }
      } catch {
        // Expiry detail is best-effort: the counts from the usage reply still stand.
      }
    }
    const details = this.latestResetCredits.get(accountId);
    const current = this.latestResets.get(accountId);
    if (details && current === resets)
      this.latestResets.set(accountId, withCodexCreditDetails(resets, details.expiries));
  }

  private addIssue(
    source: CollectionSource,
    provider: PoolProviderId,
    code: PoolDashboard['issues'][number]['code']
  ): void {
    if (
      !this.currentIssues.some(
        (issue) =>
          issue.instanceId === source.instanceId &&
          issue.provider === provider &&
          issue.code === code
      )
    ) {
      this.currentIssues.push({
        provider,
        code,
        ...(source.instanceId === undefined
          ? {}
          : {
              instanceId: source.instanceId,
              sourceLabel: source.label,
            }),
      });
    }
  }

  private async request(
    source: CollectionSource,
    path: string,
    key: string,
    signal: AbortSignal,
    body?: Record<string, unknown>,
    timeoutMs: number = REQUEST_TIMEOUT_MS,
    allowNotFound = false
  ): Promise<unknown> {
    signal.throwIfAborted();
    const response = await this.fetcher(new URL(`/v8/management/${path}`, source.upstreamOrigin), {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      redirect: 'error',
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      if (allowNotFound && response.status === 404) return null;
      throw new Error('Quota request unavailable');
    }
    return readJson(response.body, MAX_RESPONSE_BYTES, 'Quota response too large');
  }

  /** Polls one account unless it has left its inventory; `forget` aborts the poll mid-flight. */
  private async pollAccount(
    account: StoredAccount,
    authIndex: string,
    source: CollectionSource,
    key: string,
    outerSignal: AbortSignal,
    storedPlans: Map<string, number | null>,
    chatgptAccountId: string | null,
    planIntervalMs = PLAN_REFRESH_MS
  ): Promise<boolean> {
    if (!this.store.isLive(account.id)) return false;
    const own = new AbortController();
    const controllers = this.pollControllers.get(account.id) ?? new Set<AbortController>();
    controllers.add(own);
    this.pollControllers.set(account.id, controllers);
    try {
      return await this.pollLiveAccount(
        account,
        authIndex,
        source,
        key,
        AbortSignal.any([outerSignal, own.signal]),
        storedPlans,
        chatgptAccountId,
        planIntervalMs
      );
    } finally {
      controllers.delete(own);
      if (!controllers.size && this.pollControllers.get(account.id) === controllers) {
        this.pollControllers.delete(account.id);
      }
    }
  }

  private async pollLiveAccount(
    account: StoredAccount,
    authIndex: string,
    source: CollectionSource,
    key: string,
    signal: AbortSignal,
    storedPlans: Map<string, number | null>,
    chatgptAccountId: string | null,
    planIntervalMs: number
  ): Promise<boolean> {
    const provider = account.provider;
    if (!isBuiltInPoolProvider(provider)) {
      return this.pollDiscoveredAccount(account, authIndex, source, key, signal);
    }
    // Never inventoried (`collectionSource`); without this an Antigravity credential would reach
    // the Codex request below.
    if (provider === 'antigravity') return false;
    let samples: QuotaSample[];
    let windows: AccountQuotaWindow[];
    let usageBody: unknown;
    let upstream: unknown;
    let read: { seq: number; ok: boolean } | undefined;
    try {
      const claude = account.provider === 'claude';
      if (claude) {
        const started = { atMs: this.now(), seq: ++this.claudeReadCount, ok: false };
        this.claudeReads.set(account.id, started);
        read = started;
      }
      const response = await this.request(source, 'requests/api-call', key, signal, {
        authIndex,
        method: 'GET',
        url: claude ? ANTHROPIC_API_ORIGIN + ANTHROPIC_RESET_GRANT_STATUS_PATH : CODEX_USAGE_URL,
        header: claude ? CLAUDE_REQUEST_HEADERS : CODEX_REQUEST_HEADERS,
      });
      upstream = response;
      const body = quotaResponseBody(response);
      if (body === null) {
        throw new Error('Quota request unavailable');
      }
      ({ samples, windows } = quotaSamples(provider, account.id, body, this.now()));
      usageBody = body;
    } catch {
      if (!signal.aborted && this.store.isLive(account.id)) {
        console.error(`Quota request failed: ${account.provider} ${failureDetail(upstream)}`);
        this.addIssue(source, account.provider, 'quota-unavailable');
        this.store.markAccountError(account.id, this.now());
        const waitMs = retryAfterMs(upstream, this.now());
        if (waitMs !== null) this.rateLimitedUntil.set(account.id, this.now() + waitMs);
        if (isRefusal(upstream)) {
          this.refusals.set(account.id, {
            refusedAtMs: this.now(),
            recoveredAtMs: this.refusals.get(account.id)?.recoveredAtMs ?? null,
          });
        }
        const exhausted = this.exhaustedPolls.get(account.id);
        if (exhausted) {
          exhausted.checkAtMs = this.now() + EXHAUSTED_POLL_INTERVAL_MS;
          exhausted.failed = true;
        }
      }
      return false;
    }
    // The account may have left its inventory while the request was in flight. Its rows can be
    // gone, so writing a sample would fail the whole collection; nothing may be stored for it.
    if (!signal.aborted && this.store.isLive(account.id)) {
      this.refusals.delete(account.id);
      const readingAtMs = samples.length
        ? Math.min(...samples.map((sample) => sample.observedAtMs))
        : undefined;
      if (
        provider !== 'codex' &&
        readingAtMs !== undefined &&
        !this.suspectedPlanChanges.has(account.id) &&
        planChangeSuspected(this.latestPoolSamples.get(account.id), samples, this.now())
      ) {
        this.suspectedPlanChanges.set(account.id, readingAtMs);
      }
      try {
        this.store.recordSamples(samples);
        this.latestWindows.set(account.id, windows);
        this.latestPoolSamples.set(account.id, samples);
        this.latestReadingAt.set(account.id, this.now());
        if (read) read.ok = true;
        const resets = readAccountResets(provider, usageBody, this.now());
        if (resets) this.latestResets.set(account.id, resets);
        // Claude only, whose usage endpoint answers frequent reads with 429. Extra usage that can
        // still be spent keeps the account in use, so it is read every 5 minutes.
        let resumeAtMs: number | null = null;
        if (account.provider === 'claude') {
          const payload = parseClaudeUsagePayload(usageBody);
          const snapshot = normalizeClaudeUsageSnapshot(payload);
          const extra = snapshot?.extraUsage;
          const extraOpen =
            extra?.isEnabled === true &&
            extra.userDisabled !== true &&
            extra.spendLimitReached !== true &&
            (extra.utilization ?? 0) < 100;
          if (!extraOpen) resumeAtMs = exhaustedReadAtMs(samples, this.now());
          const grants = isRecord(payload)
            ? parseAnthropicResetGrantStatus(payload.cedar_ember)
            : null;
          // A read sent before a claim settled may still show the grant the claim spent.
          const spentSince = !!read && read.seq <= (this.grantsDroppedAt.get(account.id) ?? 0);
          if (grants && !spentSince) this.latestGrantStatus.set(account.id, grants);
          else this.latestGrantStatus.delete(account.id);
          if (snapshot) {
            this.latestBalances.set(account.id, {
              extraUsage: snapshot.extraUsage,
              dollarWindows: snapshot.dollarWindows,
            });
          }
        } else if (account.provider === 'codex') {
          this.latestCredits.set(
            account.id,
            normalizeCodexAccountCredits(parseCodexUsagePayload(usageBody)?.credits)
          );
        }
        if (resumeAtMs === null) this.exhaustedPolls.delete(account.id);
        else {
          const pending = this.exhaustedPolls.get(account.id)?.readAfterSeq;
          this.exhaustedPolls.set(account.id, {
            resumeAtMs,
            checkAtMs: this.now() + EXHAUSTED_POLL_INTERVAL_MS,
            readAfterSeq: read && pending !== undefined && read.seq <= pending ? pending : undefined,
          });
        }
      } catch {
        this.addIssue(source, account.provider, 'quota-unavailable');
        throw new Error('Quota sample persistence failed');
      }
      if (account.provider === 'codex') {
        await this.recordCodexResetCredits(
          account.id,
          authIndex,
          chatgptAccountId,
          source,
          key,
          signal
        );
        await this.recordCodexBilling(account.id, authIndex, chatgptAccountId, source, key, signal);
      }
      await this.recordPlan(
        { id: account.id, provider },
        authIndex,
        source,
        key,
        signal,
        usageBody,
        storedPlans,
        this.suspectedPlanChanges.has(account.id)
          ? Math.min(planIntervalMs, TARGETED_PLAN_FLOOR_MS)
          : planIntervalMs,
        this.suspectedPlanChanges.get(account.id) ?? readingAtMs
      );
    }
    return !signal.aborted && this.store.isLive(account.id);
  }

  private async pollDiscoveredAccount(
    account: StoredAccount,
    authIndex: string,
    source: CollectionSource,
    key: string,
    signal: AbortSignal
  ): Promise<boolean> {
    let reading: ReturnType<typeof decodeNormalizedQuota>;
    try {
      reading = decodeNormalizedQuota(
        await this.request(source, 'quota/fetch', key, signal, { auth_index: authIndex })
      );
    } catch {
      if (!signal.aborted && this.store.isLive(account.id)) {
        this.addIssue(source, account.provider, 'quota-unavailable');
        this.store.markAccountError(account.id, this.now());
      }
      return false;
    }
    if (signal.aborted || !this.store.isLive(account.id)) return false;
    const observedAtMs = this.now();
    const profile = this.store.getPoolProfile({
      instanceId: source.instanceId!,
      provider: account.provider,
    });
    this.store.recordDiscoveredReading(
      account.id,
      observedAtMs,
      reading.plan,
      discoveredPoolSamples(account.id, observedAtMs, reading.windows, profile)
    );
    this.latestWindows.set(account.id, reading.windows);
    this.latestReadingAt.set(account.id, observedAtMs);
    if (reading.planLabel) this.latestDiscoveredPlanLabels.set(account.id, reading.planLabel);
    else this.latestDiscoveredPlanLabels.delete(account.id);
    return true;
  }

  private async readCatalog(
    source: CollectionSource,
    key: string,
    signal: AbortSignal,
    seq?: number
  ) {
    const instanceId = source.instanceId;
    if (!instanceId) return null;
    let catalog: ReturnType<typeof parseProviderCatalog>;
    try {
      catalog = parseProviderCatalog(
        await this.request(source, 'providers', key, signal, undefined, CATALOG_TIMEOUT_MS, true)
      );
    } catch {
      return null;
    }
    if (
      signal.aborted ||
      !catalog ||
      (catalog.instanceId !== null && catalog.instanceId !== instanceId)
    )
      return null;
    if (seq !== undefined) {
      if (seq < (this.appliedCatalogSeq.get(instanceId) ?? 0)) return null;
      const elsewhere = this.collectionSources.flatMap((other) =>
        other.instanceId === instanceId ? [] : (other.declaredProviders ?? [])
      );
      this.store.replaceProviderCatalog(
        instanceId,
        sourceCatalogEntries(catalog, source.declaredProviders ?? [], elsewhere),
        this.now()
      );
      this.appliedCatalogSeq.set(instanceId, seq);
    }
    return catalog;
  }

  private async readInventory(
    source: CollectionSource,
    signal: AbortSignal,
    options: { seq?: number; discover?: boolean } = {}
  ) {
    const key = (await readFile(source.managementKeyFile, 'utf8')).trim();
    if (!boundedString(key, 8192)) throw new Error('Invalid management key');
    const catalog =
      options.seq !== undefined || options.discover
        ? await this.readCatalog(source, key, signal, options.seq)
        : null;
    const readers = new Map<string, boolean>(source.providers.map((provider) => [provider, true]));
    if (catalog) {
      // A provider omitted by a successful catalog may still have a credential to retire. Only
      // an authoritative credential listing can do that, and the absent reader isn't polled.
      if (options.seq !== undefined) {
        for (const account of this.store.listAccounts()) {
          if (
            account.instanceId === source.instanceId &&
            !account.retired &&
            !isBuiltInPoolProvider(account.provider)
          )
            readers.set(account.provider, false);
        }
      }
      for (const entry of catalog.providers) {
        if (isBuiltInPoolProvider(entry.id)) continue;
        // Not gated on lifecycle: a credential in quota cooldown is `needs_attention`, and its
        // exhausted balance is exactly what to read. Disabled credentials are skipped one by one.
        readers.set(entry.id, entry.quota.supported && entry.quota.reader !== 'none');
      }
    }
    if (!readers.size) return { key, groups: [] };
    const payload = await this.request(source, 'credentials', key, signal);
    const groups: InventoryGroup[] = [...readers].map(([provider, poll]) => ({
      provider,
      poll,
      accounts: inventory(payload, provider, this.now()),
    }));
    return { key, groups };
  }

  private stateKey(source: CollectionSource, provider: PoolProviderId): string {
    return JSON.stringify([source.instanceId ?? source.label, provider]);
  }

  /**
   * Numbers each inventory read of a source when it starts. A read whose result arrives after a
   * newer read's result was applied is stale (it may still list an account the newer read saw
   * removed) and must not be applied.
   */
  private startInventoryRead(source: CollectionSource): number {
    const id = source.instanceId ?? source.label;
    const seq = (this.inventorySeq.get(id) ?? 0) + 1;
    this.inventorySeq.set(id, seq);
    return seq;
  }

  private markInventoryUnavailable(source: CollectionSource, seq: number): void {
    const id = source.instanceId ?? source.label;
    if (seq < (this.appliedInventorySeq.get(id) ?? 0)) return;
    this.appliedInventorySeq.set(id, seq);
    for (const provider of this.inventoryProviders(source)) {
      this.inventoryStates.set(this.stateKey(source, provider), 'unavailable');
      this.addIssue(source, provider, 'inventory-unavailable');
    }
  }

  /**
   * Records one validated inventory. Returns null when it is stale. Otherwise returns the accounts
   * to poll and what changed; accounts that left are forgotten here, after their rows are retired
   * or purged and before anything can poll them again.
   */
  private applyInventory(
    source: CollectionSource,
    { key, groups }: { key: string; groups: InventoryGroup[] },
    seq: number,
    deletedNames?: ReadonlySet<string>
  ): {
    pending: (InventoryAccount & { source: CollectionSource; key: string })[];
    change: InventorySync;
    confirmed: PoolProviderId[];
  } | null {
    const id = source.instanceId ?? source.label;
    if (seq < (this.appliedInventorySeq.get(id) ?? 0)) return null;
    this.appliedInventorySeq.set(id, seq);
    const pending: (InventoryAccount & { source: CollectionSource; key: string })[] = [];
    const change: InventorySync = { added: [], removed: [], purged: [], reread: [] };
    const confirmed: PoolProviderId[] = [];
    const namesBefore = new Map(
      this.store
        .listAccounts()
        .filter((stored) => !stored.retired && stored.instanceId === source.instanceId)
        .map((stored) => [stored.id, stored])
    );
    for (const { provider, accounts, poll } of groups) {
      try {
        for (const entry of accounts) {
          if (source.instanceId !== undefined) {
            entry.account.instanceId = source.instanceId;
            entry.account.id = this.store.accountIdFor(
              source.instanceId,
              provider,
              entry.authIndex
            );
          }
        }
        const changed = this.store.recordInventory(
          provider,
          accounts.map(({ account }) => account),
          this.now(),
          source.instanceId,
          deletedNames
        );
        change.added.push(...changed.added);
        change.removed.push(...changed.removed);
        change.purged.push(...changed.purged);
        const reread = new Set<string>();
        for (const { account, signedInAt, quotaBlocked, servedAtMs } of accounts) {
          if (quotaBlocked === true) this.quotaBlocked.add(account.id);
          if (quotaBlocked === false && this.quotaBlocked.delete(account.id)) {
            // A lifted hub cooldown is a reason to check usage. Keep the usage endpoint's
            // own Retry-After and read spacing, even if a targeted read has to wait.
            const exhausted = this.exhaustedPolls.get(account.id);
            if (exhausted && poll && !account.disabled) {
              exhausted.readAfterSeq = this.claudeReadCount;
              reread.add(account.id);
            }
          }
          if (poll && !account.disabled && this.takeRecovery(account.id, servedAtMs)) {
            reread.add(account.id);
          }
          const before = this.signedInAt.get(account.id);
          this.signedInAt.set(account.id, signedInAt);
          if (before === undefined || signedInAt === null || before === signedInAt) continue;
          this.releaseHolds(account.id);
          if (!account.disabled) reread.add(account.id);
        }
        for (const { account, signInPlan } of accounts) {
          if (signInPlan === null) continue;
          const before = this.signInPlans.get(account.id);
          this.signInPlans.set(account.id, signInPlan);
          if (before === undefined || before === signInPlan) continue;
          // ChatGPT renews the sign-in when the subscription changes, long before the next
          // scheduled read would notice; its renewal date may have moved too. A Refresh just before
          // the renewal must not hold this read back for 20 s, with nothing to retry it.
          this.billingAttempts.delete(account.id);
          this.accountAttempts.delete(account.id);
          if (!account.disabled) reread.add(account.id);
        }
        change.reread.push(...reread);
        confirmed.push(provider);
        this.inventoryStates.set(this.stateKey(source, provider), 'ok');
        this.currentIssues = this.currentIssues.filter(
          (issue) =>
            !(
              issue.instanceId === source.instanceId &&
              issue.provider === provider &&
              issue.code === 'inventory-unavailable'
            )
        );
        if (poll)
          pending.push(
            ...accounts
              .filter(({ account }) => !account.disabled)
              .map((entry) => ({ ...entry, source, key }))
          );
      } catch {
        this.inventoryStates.set(this.stateKey(source, provider), 'unavailable');
        this.addIssue(source, provider, 'inventory-unavailable');
      }
    }
    const nowMs = this.now();
    for (const [accountId, remembered] of this.retiredNames) {
      if (nowMs - remembered.atMs > RETIRED_NAME_MEMORY_MS) this.retiredNames.delete(accountId);
    }
    for (const accountId of change.added) this.retiredNames.delete(accountId);
    for (const accountId of change.removed) {
      const previous = namesBefore.get(accountId);
      if (previous)
        this.retiredNames.set(accountId, {
          name: previous.name,
          provider: previous.provider,
          source,
          atMs: nowMs,
        });
    }
    this.forget([...change.removed, ...change.purged]);
    return { pending, change, confirmed };
  }

  private async collect(signal: AbortSignal): Promise<void> {
    this.currentIssues = [];
    this.forget(this.store.prune(this.now()));
    if (this.agySnapshotPath) {
      await this.ingestAgySnapshot().catch(() => false);
    }
    const inventories = await Promise.allSettled(
      this.collectionSources.map(async (source) => {
        const seq = this.startInventoryRead(source);
        let read: Awaited<ReturnType<QuotaCollector['readInventory']>>;
        try {
          read = await this.readInventory(source, signal, { seq });
        } catch {
          if (!signal.aborted) this.markInventoryUnavailable(source, seq);
          return [];
        } finally {
          this.syncedAtMs = this.now();
        }
        if (signal.aborted) return [];
        return this.applyInventory(source, read, seq)?.pending ?? [];
      })
    );
    const accounts: (InventoryAccount & { source: CollectionSource; key: string })[] = [];
    const nowMs = this.now();
    for (const result of inventories) {
      if (result.status === 'rejected') throw new Error('Quota inventory persistence failed');
      for (const entry of result.value) {
        if (this.rateLimitedUntilMs(entry.account.id) !== null) {
          // The provider asked to wait (429 Retry-After): the issue stays raised until then.
          this.addIssue(entry.source, entry.account.provider, 'quota-unavailable');
          continue;
        }
        // A targeted or claim read just read it; the next collection reads it again.
        if (this.claudeSpacedUntil(entry.account.id) > nowMs) continue;
        const exhausted = this.exhaustedPolls.get(entry.account.id);
        if (
          exhausted &&
          exhausted.readAfterSeq === undefined &&
          nowMs < exhausted.resumeAtMs &&
          nowMs < exhausted.checkAtMs
        ) {
          // Its last read failed and none is due yet: the issue stays raised.
          if (exhausted.failed)
            this.addIssue(entry.source, entry.account.provider, 'quota-unavailable');
          continue;
        }
        accounts.push(entry);
      }
    }
    const storedPlans = new Map(
      this.store.listAccounts().map((stored) => [stored.id, stored.planObservedAtMs ?? null])
    );
    let cursor = 0;
    const worker = async () => {
      while (cursor < accounts.length && !signal.aborted) {
        const { account, authIndex, chatgptAccountId, source, key } = accounts[cursor++];
        await this.pollAccount(
          account,
          authIndex,
          source,
          key,
          signal,
          storedPlans,
          chatgptAccountId
        );
      }
    };
    const workers = await Promise.allSettled([worker(), worker()]);
    if (workers.some((result) => result.status === 'rejected')) {
      throw new Error('Quota sample persistence failed');
    }
  }
}
