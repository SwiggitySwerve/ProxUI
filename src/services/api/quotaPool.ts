import type { PoolProfile } from '@/domain/providerCatalog';
import type { PoolDashboard, PoolProfileUpdate, ResetProviderId } from '@/domain/quotaPool/types';
import type { AnthropicResetGrantStatus } from './claudeResetGrants';
import { apiClient } from './client';

export interface PoolQuery {
  window: PoolDashboard['window'];
  lookback: PoolDashboard['lookbackHours'];
  multiplier: PoolDashboard['multiplier'];
  offsetDays: number;
  reveal: boolean;
}

export type PoolRefresh = Pick<PoolDashboard, 'refreshing' | 'nextRefreshAtMs' | 'lastRefreshAtMs'>;

/** One recorded reset claim (server/quota/types.ts `ResetEvent`), as the pages use it. */
export interface ResetEventView {
  id: number;
  /** The server's stored account id (a pool row's `id`). */
  accountId: string;
  provider: ResetProviderId;
  /** Claude: session, weekly, fable or full. Codex: `codex_rate_limits`. */
  kind: string;
  outcome: string;
  requestedAtMs: number;
  settledAtMs: number | null;
  cooldownCleared: boolean | null;
}
export interface ResetClaimResponse {
  outcome: string;
  replayed: boolean;
  refreshed: boolean;
  event: ResetEventView;
}

export function createQuotaPoolApi() {
  const connection = apiClient.getConnectionRevision();
  const client = apiClient.captureConnection();
  return {
    /** The connection this API was captured on; work keyed by it never crosses a switch. */
    connection,
    get: (params: PoolQuery, signal: AbortSignal) =>
      client.get<PoolDashboard>('/prox/pools', { params, signal }),
    saveProfile: (profile: PoolProfileUpdate, signal: AbortSignal) =>
      client.put<{ profile: PoolProfile }>('/prox/pool-profiles', profile, { signal }),
    refreshAccount: (accountId: string, signal: AbortSignal) =>
      client.post<{ refreshed: boolean; retryAtMs?: number | null }>(
        '/prox/refresh',
        { accountId },
        { signal }
      ),
    refresh: (signal: AbortSignal) =>
      client.post<PoolRefresh>('/prox/refresh', undefined, { signal }),
    /** Spend one reset through the server, which records it (POST /v1/resets/claim). */
    claimReset: (body: { accountId: string; clientRequestId: string; grantId?: string }) =>
      client.post<ResetClaimResponse>('/prox/resets/claim', body),
    /**
     * A Claude account's reset grants as the server holds them (GET /v1/resets/grants): its last
     * reading while current, else one read it records. Pages never read them from the hub.
     */
    resetGrants: (accountId: string) =>
      client.get<{ status: AnthropicResetGrantStatus; observedAtMs: number }>(
        '/prox/resets/grants',
        { params: { accountId } }
      ),
    resetEvents: (provider: ResetProviderId, signal: AbortSignal) =>
      client.get<{ events: ResetEventView[] }>('/prox/resets/events', {
        params: { provider },
        signal,
      }),
  };
}
