/**
 * Auth files and OAuth excluded-model API
 */

import { notifyAuthFilesChanged } from '@/features/authFiles/authFilesEvents';
import { apiClient } from './client';
import { strongConfigTag } from './configEtag';
import { createConfigValueApi, guardConfigConnection } from './configValue';
import type { ManagementTransport, SourceSession } from './sourceSession';
import { isRecord } from '@/utils/helpers';
import type { AuthFilesResponse } from '@/types/authFile';
import type { OAuthModelAliasEntry } from '@/types';
import { normalizeOAuthProviderKey } from '@/utils/providerKeys';
import { getQuotaCacheKey } from '@/utils/quota/identity';
import {
  normalizeRecentRequestAuthIndex,
  normalizeRecentRequestBuckets,
  normalizeUsageTotal,
} from '@/utils/recentRequests';
import { parseTimestampMs } from '@/utils/timestamp';
import { normalizeAuthFileCooldowns, normalizeCooldownTimestamp } from './authFileCooldowns';

type AuthFileStatusResponse = { status: string; disabled: boolean };
export type AuthFileLookup = { name: string; authIndex?: string };
type AuthFileEntry = AuthFilesResponse['files'][number];
export type AuthFileFieldsPatch = {
  request_retry?: number | null;
  model_aliases?: Array<{
    name: string;
    alias: string;
    fork?: boolean;
    'display-name'?: string;
    'force-mapping'?: boolean;
  }>;
  request_scoped_errors?: Array<{
    status?: number;
    match?: string[];
    'match-regexr'?: string[];
    action?: string;
  }>;
  prefix?: string;
  proxy_url?: string;
  headers?: Record<string, string>;
  priority?: number;
  weight?: number | null;
  disable_cooling?: boolean;
  'disable-cooling'?: boolean;
  websockets?: boolean;
  using_api?: boolean;
  use_siwc?: boolean;
  note?: string;
  excluded_models?: string[];
  'excluded-models'?: string[];
  expired?: string;
};
type AuthFileBatchFailure = { name: string; error: string };
type AuthFileBatchUploadResponse = {
  status?: string;
  uploaded?: number;
  files?: unknown;
  failed?: unknown;
};
type AuthFileBatchDeleteResponse = {
  status?: string;
  deleted?: number;
  files?: unknown;
  failed?: unknown;
};
type AuthFileBatchUploadResult = {
  status: string;
  uploaded: number;
  files: string[];
  failed: AuthFileBatchFailure[];
};
type AuthFileBatchDeleteResult = {
  status: string;
  deleted: number;
  files: string[];
  failed: AuthFileBatchFailure[];
};

const normalizeRequestedAuthFileNames = (names: string[]): string[] => {
  const seen = new Set<string>();
  const normalized: string[] = [];

  names.forEach((name) => {
    const trimmed = String(name ?? '').trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    normalized.push(trimmed);
  });

  return normalized;
};

const normalizeBatchFileNames = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return normalizeRequestedAuthFileNames(value.map((item) => String(item ?? '')));
};

const normalizeBatchFailures = (value: unknown): AuthFileBatchFailure[] => {
  if (!Array.isArray(value)) return [];

  return value.reduce<AuthFileBatchFailure[]>((result, item) => {
    if (!item || typeof item !== 'object') return result;
    const entry = item as Record<string, unknown>;
    const name = String(entry.name ?? '').trim();
    const error =
      typeof entry.error === 'string'
        ? entry.error.trim()
        : typeof entry.message === 'string'
          ? entry.message.trim()
          : '';

    if (!name && !error) return result;
    result.push({ name, error: error || 'Unknown error' });
    return result;
  }, []);
};

const normalizeBatchUploadResponse = (
  payload: AuthFileBatchUploadResponse | undefined,
  requestedNames: string[]
): AuthFileBatchUploadResult => {
  const failed = normalizeBatchFailures(payload?.failed);
  const filesFromPayload = normalizeBatchFileNames(payload?.files);
  // Backend single-file success path returns only {status:"ok"} (auth_files.go:680).
  // Derive count + names from the request when no failures and counts are absent.
  const inferFromRequest = payload?.uploaded === undefined && failed.length === 0;
  return {
    status: payload?.status ?? (failed.length > 0 ? 'partial' : 'ok'),
    uploaded: payload?.uploaded ?? (inferFromRequest ? requestedNames.length : 0),
    files: filesFromPayload.length ? filesFromPayload : inferFromRequest ? [...requestedNames] : [],
    failed,
  };
};

const normalizeBatchDeleteResponse = (
  payload: AuthFileBatchDeleteResponse | undefined,
  requestedNames: string[]
): AuthFileBatchDeleteResult => {
  const failed = normalizeBatchFailures(payload?.failed);
  const filesFromPayload = normalizeBatchFileNames(payload?.files);
  // Backend single-name delete returns only {status:"ok"} (auth_files.go:794).
  const inferFromRequest = payload?.deleted === undefined && failed.length === 0;
  return {
    status: payload?.status ?? (failed.length > 0 ? 'partial' : 'ok'),
    deleted: payload?.deleted ?? (inferFromRequest ? requestedNames.length : 0),
    files: filesFromPayload.length ? filesFromPayload : inferFromRequest ? [...requestedNames] : [],
    failed,
  };
};

const readTextField = (entry: AuthFileEntry, key: string): string => {
  const value = entry[key];
  return typeof value === 'string' ? value.trim() : '';
};

const readDateField = (entry: AuthFileEntry): number => {
  const candidates = [entry['modtime'], entry['updated_at'], entry['last_refresh']];

  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value < 1e12 ? value * 1000 : value;
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) continue;
      const asNumber = Number(trimmed);
      if (Number.isFinite(asNumber)) {
        return asNumber < 1e12 ? asNumber * 1000 : asNumber;
      }
      const parsed = parseTimestampMs(trimmed);
      if (!Number.isNaN(parsed)) {
        return parsed;
      }
    }
  }

  return 0;
};

const isRuntimeOnlyEntry = (entry: AuthFileEntry): boolean => entry['runtime_only'] === true;

const hasMeaningfulValue = (value: unknown): boolean => {
  if (value == null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
};

const countMeaningfulFields = (entry: AuthFileEntry): number =>
  Object.values(entry).reduce<number>(
    (count, value) => count + (hasMeaningfulValue(value) ? 1 : 0),
    0
  );

const authFilePriorityScore = (entry: AuthFileEntry): number => {
  let score = 0;
  if (readTextField(entry, 'source').toLowerCase() === 'file') score += 32;
  if (readTextField(entry, 'path')) score += 16;
  if (!isRuntimeOnlyEntry(entry)) score += 8;
  if (entry.disabled !== true) score += 4;
  if (readDateField(entry) > 0) score += 2;
  return score;
};

const compareAuthFileEntries = (left: AuthFileEntry, right: AuthFileEntry): number => {
  const scoreDiff = authFilePriorityScore(right) - authFilePriorityScore(left);
  if (scoreDiff !== 0) return scoreDiff;

  const dateDiff = readDateField(right) - readDateField(left);
  if (dateDiff !== 0) return dateDiff;

  const fieldDiff = countMeaningfulFields(right) - countMeaningfulFields(left);
  if (fieldDiff !== 0) return fieldDiff;

  return 0;
};

const mergeAuthFileEntries = (entries: AuthFileEntry[]): AuthFileEntry => {
  const [primary, ...rest] = [...entries].sort(compareAuthFileEntries);
  const merged: AuthFileEntry = { ...primary };

  rest.forEach((entry) => {
    Object.entries(entry).forEach(([key, value]) => {
      // Cooldown snapshots are atomic: [] and null are meaningful, not missing fields.
      if (key === 'cooldowns' && Object.prototype.hasOwnProperty.call(merged, key)) return;
      if (!hasMeaningfulValue(merged[key]) && hasMeaningfulValue(value)) {
        merged[key] = value;
      }
    });
  });

  return merged;
};

const INTEGER_STRING_PATTERN = /^[+-]?\d+$/;

const readIntegerField = (value: unknown): number | undefined => {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || !INTEGER_STRING_PATTERN.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
};

const readRuntimeOnlyField = (entry: AuthFileEntry): boolean => {
  const raw = entry['runtime_only'] ?? entry.runtimeOnly;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') return raw.trim().toLowerCase() === 'true';
  return false;
};

const readBooleanField = (value: unknown): boolean | undefined => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
  }
  return undefined;
};

/**
 * Normalize backend kebab/snake_case fields into AuthFileItem camelCase fields.
 * Preserve raw fields for quota resolvers that read plan_type, id_token,
 * metadata and attributes directly.
 */
const normalizeAuthFileEntry = (
  entry: AuthFileEntry,
  observedAt: string | undefined,
  receivedAtMs: number
): AuthFileEntry => {
  const declaredStatusMessage =
    typeof entry.statusMessage === 'string' ? entry.statusMessage.trim() : '';
  const statusMessage = readTextField(entry, 'status_message') || declaredStatusMessage;
  const nextRetryAfter = normalizeCooldownTimestamp(entry['next_retry_after']);
  const note = readTextField(entry, 'note');
  const email = readTextField(entry, 'email');
  // Never normalize account/account_type: API-key credentials expose secrets there.
  const projectId = readTextField(entry, 'project_id');
  const modified = readDateField(entry);
  const priority = readIntegerField(entry['priority']);
  const weight = readIntegerField(entry['weight']);
  const supportsQuota = readBooleanField(entry['supports_quota'] ?? entry.supportsQuota);
  const quotaProvider =
    readTextField(entry, 'quota_provider') || readTextField(entry, 'quotaProvider');
  const quotaPluginId =
    readTextField(entry, 'quota_plugin_id') || readTextField(entry, 'quotaPluginId');

  return {
    ...entry,
    siwcBindSupported: entry.siwc_bind_supported === true,
    useSiwc: entry.use_siwc === true,
    siwcBound: entry.siwc_bound === true,
    siwcStatus:
      entry.siwc_status === 'off' ||
      entry.siwc_status === 'valid' ||
      entry.siwc_status === 'invalid'
        ? entry.siwc_status
        : undefined,
    siwcExpiresAt: readTextField(entry, 'siwc_expires_at') || undefined,
    cooldownSnapshot: normalizeAuthFileCooldowns(entry.cooldowns, observedAt, receivedAtMs),
    runtimeOnly: readRuntimeOnlyField(entry),
    authIndex: normalizeRecentRequestAuthIndex(entry['auth_index'] ?? entry.authIndex),
    ...(supportsQuota !== undefined ? { supportsQuota } : {}),
    ...(quotaProvider ? { quotaProvider } : {}),
    quotaPluginId: quotaPluginId || undefined,
    recentRequests: normalizeRecentRequestBuckets(entry.recent_requests ?? entry.recentRequests),
    successCount: normalizeUsageTotal(entry.success),
    failureCount: normalizeUsageTotal(entry.failed),
    ...(statusMessage ? { statusMessage } : {}),
    ...(nextRetryAfter ? { nextRetryAfter } : {}),
    ...(modified > 0 ? { modified } : {}),
    priority,
    weight,
    ...(note ? { note } : {}),
    ...(email ? { email } : {}),
    ...(projectId ? { projectId } : {}),
  };
};

export const normalizeAuthFilesResponse = (
  payload: AuthFilesResponse,
  receivedAtMs = Date.now()
): AuthFilesResponse => {
  const observedAt = normalizeCooldownTimestamp(payload?.observed_at);
  const files = Array.isArray(payload?.files) ? payload.files : [];
  const grouped = new Map<string, AuthFileEntry[]>();

  files.forEach((entry) => {
    const name = readTextField(entry, 'name');
    const key = name
      ? getQuotaCacheKey({
          ...entry,
          name,
          authIndex: normalizeRecentRequestAuthIndex(entry['auth_index'] ?? entry.authIndex),
        })
      : JSON.stringify(entry);
    const bucket = grouped.get(key);
    if (bucket) {
      bucket.push(entry);
      return;
    }
    grouped.set(key, [entry]);
  });

  const normalizedFiles = Array.from(grouped.values()).map((entries) =>
    normalizeAuthFileEntry(mergeAuthFileEntries(entries), observedAt, receivedAtMs)
  );
  normalizedFiles.sort((left, right) => {
    const nameOrder = readTextField(left, 'name').localeCompare(
      readTextField(right, 'name'),
      undefined,
      { sensitivity: 'accent' }
    );
    if (nameOrder !== 0) return nameOrder;
    return String(left.authIndex ?? '').localeCompare(String(right.authIndex ?? ''), undefined, {
      sensitivity: 'accent',
    });
  });

  return {
    ...payload,
    observedAt,
    files: normalizedFiles,
    total: normalizedFiles.length,
  };
};

const normalizeOauthExcludedModels = (payload: unknown): Record<string, string[]> => {
  if (!payload || typeof payload !== 'object') return {};

  const source = payload as Record<string, unknown>;

  const result: Record<string, string[]> = {};

  Object.entries(source as Record<string, unknown>).forEach(([provider, models]) => {
    const key = normalizeOAuthProviderKey(String(provider ?? ''));
    if (!key) return;

    const rawList = Array.isArray(models)
      ? models
      : typeof models === 'string'
        ? models.split(/[\n,]+/)
        : [];

    const normalized = result[key] ?? [];
    const seen = new Set(normalized.map((item) => item.toLowerCase()));
    rawList.forEach((item) => {
      const trimmed = String(item ?? '').trim();
      if (!trimmed) return;
      const modelKey = trimmed.toLowerCase();
      if (seen.has(modelKey)) return;
      seen.add(modelKey);
      normalized.push(trimmed);
    });

    result[key] = normalized;
  });

  return result;
};

export const normalizeOauthModelAlias = (
  payload: unknown
): Record<string, OAuthModelAliasEntry[]> => {
  if (!payload || typeof payload !== 'object') return {};

  const source = payload as Record<string, unknown>;

  const result: Record<string, OAuthModelAliasEntry[]> = {};

  Object.entries(source as Record<string, unknown>).forEach(([channel, mappings]) => {
    const key = normalizeOAuthProviderKey(String(channel ?? ''));
    if (!key) return;
    if (!Array.isArray(mappings)) return;

    const normalized = result[key] ?? [];
    const seenAlias = new Set(normalized.map((entry) => entry.alias.toLowerCase()));
    mappings
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        const entry = item as Record<string, unknown>;
        const name = String(entry.name ?? entry.id ?? entry.model ?? '').trim();
        const alias = String(entry.alias ?? '').trim();
        if (!name || !alias) return null;
        const fork = entry.fork === true;
        const forceMappingValue = entry['force-mapping'] ?? entry.forceMapping;
        const normalizedEntry: OAuthModelAliasEntry = { name, alias };
        if (fork) normalizedEntry.fork = true;
        const displayName = entry['display-name'] ?? entry.displayName;
        if (typeof displayName === 'string') normalizedEntry.displayName = displayName;
        if (typeof entry.openapi === 'boolean') normalizedEntry.openapi = entry.openapi;
        if (typeof forceMappingValue === 'boolean') {
          normalizedEntry.forceMapping = forceMappingValue;
        }
        return normalizedEntry;
      })
      .filter(Boolean)
      .forEach((entry) => {
        const aliasEntry = entry as OAuthModelAliasEntry;
        const aliasKey = aliasEntry.alias.toLowerCase();
        if (seenAlias.has(aliasKey)) return;
        seenAlias.add(aliasKey);
        normalized.push(aliasEntry);
      });

    if (normalized.length) {
      result[key] = normalized;
    }
  });

  return result;
};

export const serializeOauthModelAliases = (
  aliases: OAuthModelAliasEntry[]
): Array<Record<string, unknown>> =>
  aliases.map((entry) => {
    const payload: Record<string, unknown> = {
      name: entry.name,
      alias: entry.alias,
    };
    if (entry.fork) payload.fork = true;
    if (entry.displayName !== undefined) payload['display-name'] = entry.displayName;
    if (entry.openapi !== undefined) payload.openapi = entry.openapi;
    if (typeof entry.forceMapping === 'boolean') {
      payload['force-mapping'] = entry.forceMapping;
    }
    return payload;
  });

/**
 * An account's own excluded-models list from its credential file, read the way the backend reads it
 * (CLIProxyAPI synthesizer/file.go ExtractExcludedModelsFromMetadata): canonical `excluded_models`
 * wins whenever the key is present, `excluded-models` is the legacy alias, and a comma-separated
 * string is accepted for hand-written files. Returns null when the file has no list (the account
 * then follows the provider list). Only the list leaves this function; callers never see the file.
 */
export const extractAccountExcludedModels = (fileText: string): string[] | null => {
  const parsed: unknown = JSON.parse(fileText);
  if (!isRecord(parsed)) throw new Error('Invalid credential file');
  const key = Object.prototype.hasOwnProperty.call(parsed, 'excluded_models')
    ? 'excluded_models'
    : 'excluded-models';
  const raw = parsed[key];
  if (raw === undefined || raw === null) return null;
  const values =
    typeof raw === 'string'
      ? raw.split(',')
      : Array.isArray(raw)
        ? raw.filter((item): item is string => typeof item === 'string')
        : null;
  if (values === null) throw new Error(`Invalid ${key} in credential file`);
  const seen = new Set<string>();
  const rules: string[] = [];
  for (const value of values) {
    const rule = value.trim();
    if (!rule || seen.has(rule.toLowerCase())) continue;
    seen.add(rule.toLowerCase());
    rules.push(rule);
  }
  return rules;
};

const OAUTH_MODEL_ALIAS_ENDPOINT = '/config/oauth/model-alias';
const OAUTH_EXCLUDED_MODELS_ENDPOINT = '/config/oauth/excluded-models';

export interface AuthFileRefreshResult {
  id: string;
  success: boolean;
  error?: string;
}

export const normalizeAuthFileRefreshResults = (payload: unknown): AuthFileRefreshResult[] => {
  if (!isRecord(payload) || payload.ok !== true || !Array.isArray(payload.results)) {
    throw new Error('Invalid credential refresh response');
  }
  return payload.results.map((entry: unknown) => {
    if (
      !isRecord(entry) ||
      typeof entry.id !== 'string' ||
      !entry.id.trim() ||
      typeof entry.success !== 'boolean'
    ) {
      throw new Error('Invalid credential refresh result');
    }
    // Whitelist result fields: never expose credential metadata or tokens.
    return {
      id: entry.id,
      success: entry.success,
      ...(!entry.success && typeof entry.error === 'string' ? { error: entry.error } : {}),
    };
  });
};

export interface AuthFileCooldownResetResponse {
  status: 'ok';
  auth_index: string;
  models: string[];
}

const configurationConflict = () => new Error('The configuration changed; refresh and try again.');

type OauthMapWrites = Map<string, Promise<void>>;

// A session can have several API facades, but only one writer per OAuth map.
const sourceOauthMapWrites = new WeakMap<SourceSession['owner'], OauthMapWrites>();

export function createAuthFilesApi(session: SourceSession) {
  let writes = sourceOauthMapWrites.get(session.owner);
  if (!writes) {
    writes = new Map();
    sourceOauthMapWrites.set(session.owner, writes);
  }
  const api = buildAuthFilesApi(
    session.management,
    () => {
      const signal = session.signal;
      return () => {
        signal.throwIfAborted();
        session.assertCurrent();
      };
    },
    writes
  );
  return {
    ...api,
    // Deleting everything changes membership like any other delete. No names are known here,
    // so the server only retires the accounts; their rows are purged after the grace period.
    deleteAll: async () => {
      const result = await api.deleteAll();
      await notifyAuthFilesChanged(session.owner, { reason: 'delete' });
      return result;
    },
  };
}

function buildAuthFilesApi(
  transport: ManagementTransport,
  guardConnection: () => () => void,
  oauthMapWrites: OauthMapWrites = new Map(),
  queueScope: () => string = () => ''
) {
  const { getConfigValue, guardConfigConnection: captureGuard } = createConfigValueApi(
    transport,
    guardConnection
  );

  // v8 replaces a whole provider map. Serialize local read/modify/write operations
  // so a batch cannot overwrite another provider's changes with an older snapshot.
  function queueOauthMapWrite(path: string, write: () => Promise<void>): Promise<void> {
    const assertConnection = captureGuard();
    const queueKey = `${queueScope()}:${path}`;
    const previous = oauthMapWrites.get(queueKey) ?? Promise.resolve();
    const pending = previous.then(async () => {
      assertConnection();
      await write();
    });
    const settled = pending.then(
      () => undefined,
      () => undefined
    );
    oauthMapWrites.set(queueKey, settled);
    void settled.then(() => {
      if (oauthMapWrites.get(queueKey) === settled) oauthMapWrites.delete(queueKey);
    });
    return pending;
  }

  async function updateOauthProviderMap(path: string, provider: string, value?: unknown) {
    const key = normalizeOAuthProviderKey(provider);
    if (!key) throw new Error('Invalid OAuth provider');
    return queueOauthMapWrite(path, async () => {
      const assertConnection = captureGuard();
      // A missing map answers 404 without a tag, so read the map and its tag from one config.
      const { data, headers } = await transport.getRaw('/config');
      assertConnection();
      const etag = strongConfigTag(headers.etag);
      if (!etag) throw configurationConflict();
      const oauth: unknown = isRecord(data) ? (data.oauth ?? {}) : null;
      if (!isRecord(oauth)) throw new Error('Invalid OAuth configuration');
      const current: unknown = oauth[path.slice(path.lastIndexOf('/') + 1)];
      if (current != null && !isRecord(current)) throw new Error('Invalid OAuth configuration map');
      // v8 reads preserve YAML key spelling. The UI groups normalized providers, so
      // remove every spelling of this provider, preserving unrelated entries verbatim.
      const next = Object.fromEntries(
        Object.entries(current ?? {}).filter(([name]) => normalizeOAuthProviderKey(name) !== key)
      );
      if (value !== undefined) {
        Object.defineProperty(next, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      try {
        await transport.put(path, next, { headers: { 'If-Match': etag } });
      } catch (error) {
        if (isRecord(error) && error.status === 412) throw configurationConflict();
        throw error;
      }
    });
  }

  const api = {
    list: async (lookup?: AuthFileLookup) => {
      const payload = await transport.get<AuthFilesResponse>(
        '/credentials',
        lookup ? { params: { name: lookup.name, auth_index: lookup.authIndex } } : undefined
      );
      // This call requests the complete inventory. A malformed or truncated success
      // must not erase accounts or authorize bulk actions as an empty inventory.
      if (
        !isRecord(payload) ||
        !Array.isArray(payload.files) ||
        (payload.has_more !== undefined && payload.has_more !== false) ||
        (payload.total !== undefined && payload.total !== payload.files.length) ||
        (payload.page !== undefined && payload.page !== 1) ||
        payload.files.some(
          (entry) => !isRecord(entry) || typeof entry.name !== 'string' || !entry.name.trim()
        )
      ) {
        throw new Error('Invalid credential inventory');
      }
      return normalizeAuthFilesResponse(payload);
    },

    setStatus: (name: string, disabled: boolean, authIndex?: string) =>
      transport.patch<AuthFileStatusResponse>('/credentials/status', {
        name,
        disabled,
        ...(authIndex ? { auth_index: authIndex } : {}),
      }),

    patchFields: (name: string, fields: AuthFileFieldsPatch) =>
      transport.patch('/credentials/fields', { name, ...fields }),

    requestManualRefresh: async (name: string, authIndex?: string): Promise<void> => {
      // The refresh response may include tokens. Never return it to callers.
      await transport.post<unknown>('/credentials/refresh', {
        name,
        ...(authIndex ? { auth_index: authIndex } : {}),
      });
    },

    requestAllManualRefresh: async (): Promise<AuthFileRefreshResult[]> => {
      const response = await transport.post<unknown>(
        '/credentials/refresh',
        { all: true },
        { timeout: 300_000 }
      );
      return normalizeAuthFileRefreshResults(response);
    },

    resetCooldown: (authIndex: string) =>
      transport.post<AuthFileCooldownResetResponse>('/routing/cooldown/reset', {
        auth_index: authIndex,
      }),

    uploadFiles: async (files: File[]): Promise<AuthFileBatchUploadResult> => {
      const requestedNames = files.map((file) => file.name);
      if (requestedNames.length === 0) {
        return { status: 'ok', uploaded: 0, files: [], failed: [] };
      }

      const formData = new FormData();
      files.forEach((file) => {
        formData.append('file', file, file.name);
      });
      const payload = await transport.postForm<AuthFileBatchUploadResponse>(
        '/credentials',
        formData
      );
      return normalizeBatchUploadResponse(payload, requestedNames);
    },

    deleteFiles: async (names: string[]): Promise<AuthFileBatchDeleteResult> => {
      const requestedNames = normalizeRequestedAuthFileNames(names);
      if (requestedNames.length === 0) {
        return { status: 'ok', deleted: 0, files: [], failed: [] };
      }

      const payload = await transport.delete<AuthFileBatchDeleteResponse>('/credentials', {
        data: { names: requestedNames },
      });
      return normalizeBatchDeleteResponse(payload, requestedNames);
    },

    deleteFile: (name: string) => api.deleteFiles([name]),

    deleteAll: () => transport.delete('/credentials', { params: { all: true } }),

    download: async (name: string): Promise<Blob> => {
      const response = await transport.getRaw(
        `/credentials/download?name=${encodeURIComponent(name)}`,
        {
          responseType: 'blob',
        }
      );
      return response.data as Blob;
    },

    downloadText: async (name: string): Promise<string> => {
      const blob = await api.download(name);
      return blob.text();
    },

    // OAuth excluded models
    async getOauthExcludedModels(): Promise<Record<string, string[]>> {
      const data = await getConfigValue(OAUTH_EXCLUDED_MODELS_ENDPOINT, {});
      return normalizeOauthExcludedModels(data);
    },

    saveOauthExcludedModels: (provider: string, models: string[]) =>
      updateOauthProviderMap(OAUTH_EXCLUDED_MODELS_ENDPOINT, provider, models),

    deleteOauthExcludedEntry: (provider: string) =>
      updateOauthProviderMap(OAUTH_EXCLUDED_MODELS_ENDPOINT, provider),

    /** One provider's list; null when the provider has no entry. */
    async readProviderExcludedModels(provider: string): Promise<string[] | null> {
      const key = normalizeOAuthProviderKey(provider);
      const lists = await api.getOauthExcludedModels();
      const rules = lists[key] ?? [];
      return rules.length > 0 ? rules : null;
    },

    /** Replace one provider's list; null or [] removes the entry. */
    writeProviderExcludedModels: (provider: string, rules: string[] | null) =>
      rules && rules.length > 0
        ? updateOauthProviderMap(OAUTH_EXCLUDED_MODELS_ENDPOINT, provider, rules)
        : updateOauthProviderMap(OAUTH_EXCLUDED_MODELS_ENDPOINT, provider),

    /**
     * An account's own list (null = none, it follows the provider list). The credential list does
     * not carry this field, so the file is downloaded and discarded after the list is extracted.
     */
    async readAccountExcludedModels(name: string): Promise<string[] | null> {
      return extractAccountExcludedModels(await api.downloadText(name));
    },

    /**
     * Replace an account's own list. Always the canonical key: the backend normalizes stored
     * metadata to `excluded_models` and only re-registers models when that key is patched.
     * null or [] clears it, and the account follows the provider list again.
     */
    writeAccountExcludedModels: (name: string, rules: string[] | null) =>
      api.patchFields(name, { excluded_models: rules ?? [] }),

    replaceOauthExcludedModels: (map: Record<string, string[]>) =>
      queueOauthMapWrite(OAUTH_EXCLUDED_MODELS_ENDPOINT, async () => {
        await transport.put(OAUTH_EXCLUDED_MODELS_ENDPOINT, normalizeOauthExcludedModels(map));
      }),

    // OAuth model aliases
    async getOauthModelAlias(): Promise<Record<string, OAuthModelAliasEntry[]>> {
      const data = await getConfigValue(OAUTH_MODEL_ALIAS_ENDPOINT, {});
      return normalizeOauthModelAlias(data);
    },

    saveOauthModelAlias: async (channel: string, aliases: OAuthModelAliasEntry[]) => {
      const normalizedChannel = normalizeOAuthProviderKey(String(channel ?? ''));
      const normalizedAliases =
        normalizeOauthModelAlias({ [normalizedChannel]: aliases })[normalizedChannel] ?? [];
      await updateOauthProviderMap(
        OAUTH_MODEL_ALIAS_ENDPOINT,
        normalizedChannel,
        serializeOauthModelAliases(normalizedAliases)
      );
    },

    deleteOauthModelAlias: (channel: string) =>
      updateOauthProviderMap(OAUTH_MODEL_ALIAS_ENDPOINT, channel),

    // Get models supported by the credential
    async getModelsForAuthFile(
      name: string
    ): Promise<{ id: string; display_name?: string; type?: string; owned_by?: string }[]> {
      const data = await transport.get<Record<string, unknown>>(
        `/credentials/models?name=${encodeURIComponent(name)}`
      );
      const models = data.models ?? data['models'];
      return Array.isArray(models)
        ? (models as { id: string; display_name?: string; type?: string; owned_by?: string }[])
        : [];
    },

    // Get model definitions for the specified channel
    async getModelDefinitions(
      channel: string
    ): Promise<{ id: string; display_name?: string; type?: string; owned_by?: string }[]> {
      const normalizedChannel = normalizeOAuthProviderKey(String(channel ?? ''));
      if (!normalizedChannel) return [];
      const data = await transport.get<Record<string, unknown>>(
        `/routing/model-definitions/${encodeURIComponent(normalizedChannel)}`
      );
      const models = data.models ?? data['models'];
      return Array.isArray(models)
        ? (models as { id: string; display_name?: string; type?: string; owned_by?: string }[])
        : [];
    },
  };

  return api;
}

// Compatibility facade follows the mutable single-source management connection.
export const authFilesApi = buildAuthFilesApi(apiClient, guardConfigConnection, new Map(), () =>
  String(apiClient.getConnectionRevision())
);
