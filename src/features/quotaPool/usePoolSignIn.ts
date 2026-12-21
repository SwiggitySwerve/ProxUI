import { useEffect, useState } from 'react';
import type { QuotaPool } from '@/domain/quotaPool/types';
import { canonicalCredentialProvider } from '@/domain/providerSources/ownership';
import { OAUTH_PROVIDERS } from '@/features/oauth/providers';
import { sourceOwnerKey, type SourceSession } from '@/services/api/sourceSession';
import { useCredentialInventoryStore, useSourceFiles } from '@/stores/useCredentialInventoryStore';
import { useProviderSources } from '@/stores/useProviderSources';
import { normalizeAuthIndex } from '@/utils/authIndex';
import { signInExpired } from './model/signInExpired';
import { usePendingTab } from './usePendingTab';

/** Which of a pool's accounts lost their sign-in, and signing one in again on the pool's own hub. */
export function usePoolSignIn(pool: QuotaPool) {
  // An unreadable account may have lost its sign-in; the hub's credential list says so. It is
  // read only when a row needs it.
  const registry = useProviderSources();
  const sourceView = registry.sources.find((view) => view.source.instanceId === pool.instanceId);
  const errorIds = pool.accounts
    .filter((account) => account.status === 'error')
    .map((account) => account.id)
    .join(',');
  const sourceOwner =
    sourceView?.status === 'ready' && errorIds ? sourceView.session?.owner : undefined;
  const sourceOwnerId = sourceOwner ? sourceOwnerKey(sourceOwner) : null;
  const sourceFiles = useSourceFiles(sourceOwner);
  // Re-read the list whenever another account fails, even if it is cached: a credential can lose
  // its sign-in after the list was read, and the inventory poll only notices added or removed ones.
  useEffect(() => {
    if (sourceOwnerId) void useCredentialInventoryStore.getState().refresh();
  }, [sourceOwnerId, errorIds]);
  // Each account whose sign-in expired, with its credential's auth index: signing in again
  // replaces exactly that credential.
  const expired: ReadonlyMap<string, string> = new Map(
    pool.accounts.flatMap((account) => {
      const file = signInExpired(sourceFiles, pool.instanceId, pool.provider, account);
      const authIndex = normalizeAuthIndex(file?.auth_index ?? file?.authIndex);
      return authIndex ? [[account.id, authIndex] as const] : [];
    })
  );
  // "Sign in again" opens the provider's sign-in here, on the pool's own hub. Without a built-in
  // sign-in or a ready hub it falls back to the OAuth page.
  // A Claude pool signs in with the OAuth provider "anthropic".
  const card = OAUTH_PROVIDERS.find(
    (entry) => canonicalCredentialProvider(entry.id) === pool.provider
  );
  const session = sourceView?.status === 'ready' ? sourceView.session : null;
  // A click belongs to the hub session it was made on: a session that drops and comes back
  // never replays it.
  const [request, setRequest] = useState<{
    session: SourceSession;
    count: number;
    authIndex: string;
  } | null>(null);
  // The provider's sign-in page loads in a tab the click opens; a tab still blank is closed when
  // this pool goes or the hub session changes.
  const tab = usePendingTab(session);
  const start = (accountId: string) => {
    const authIndex = expired.get(accountId);
    if (!authIndex || !session) return;
    const count = request?.session === session ? request.count + 1 : 1;
    tab.open(count);
    setRequest({ session, count, authIndex });
  };
  return {
    expired,
    /** Null when this pool's sign-in lives on the OAuth page only. */
    start: card && session ? start : null,
    active:
      request && card && request.session === session
        ? {
            session: request.session,
            card,
            request: request.count,
            tab,
            targetAuthIndex: request.authIndex,
          }
        : null,
  };
}
