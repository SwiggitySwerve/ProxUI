import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import type { ServerAccount } from '@/domain/quotaPool/accounts';
import type { SourceSession } from '@/services/api/sourceSession';
import { sourceQuotaStore } from '@/stores/sourceQuotaStores';
import { useCredentialInventoryStore } from '@/stores/useCredentialInventoryStore';
import { servedByServer, useServerAccountsStore } from '@/stores/useServerAccountsStore';
import type { AuthFileItem } from '@/types';
import { onPoolAccountRefreshed } from './accountSync';
import { projectServerAccounts, serverAccountFor } from './serverQuota';

/**
 * Holds the one accounts poller while a page is mounted (about 30 s while visible, and on focus).
 * A claim from any page has the server re-read the account (accountSync.ts), and a credential
 * change commits a new inventory once the server has synced it (which reads an account signed in
 * again); the readings are fetched again right after either.
 */
export function useServerAccountsPoller() {
  useEffect(() => {
    const release = useServerAccountsStore.getState().acquire();
    const pollFresh = () => void useServerAccountsStore.getState().pollFresh();
    const unlisten = onPoolAccountRefreshed(pollFresh);
    const unsubscribe = useCredentialInventoryStore.subscribe((current, previous) => {
      if (current.revision !== previous.revision) pollFresh();
    });
    return () => {
      unlisten();
      unsubscribe();
      release();
    };
  }, []);
}

/**
 * Mount on a page that shows a source's credentials: it holds the poller and writes the server's
 * readings of the served credentials into the source session's shared quota store.
 */
export function useServerQuota(session: SourceSession, files: readonly AuthFileItem[] | undefined) {
  const { t } = useTranslation();
  const routing = useServerAccountsStore((state) => state.routing);
  const accounts = useServerAccountsStore((state) => state.accounts);
  useServerAccountsPoller();
  useEffect(() => {
    if (!files) return;
    projectServerAccounts({
      owner: session.owner,
      files,
      routing,
      accounts,
      store: sourceQuotaStore(session.owner),
      t,
    });
  }, [files, routing, accounts, session.owner, t]);
}

/** Whether this source's credentials of `provider` are served from the history server. */
export function useServedByServer(instanceId: string | undefined, provider: string): boolean {
  return useServerAccountsStore((state) => servedByServer(state.routing, instanceId, provider));
}

/** The history server's account for one credential, when it serves it and has read it. */
export function useServerAccount(
  instanceId: string | undefined,
  provider: string,
  file: AuthFileItem
): ServerAccount | undefined {
  return useServerAccountsStore((state) =>
    serverAccountFor(state.routing, state.accounts, instanceId, provider, file)
  );
}
