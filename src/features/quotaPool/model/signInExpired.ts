import { authFileStatusWarning } from '@/features/authFiles/constants';
import type { PoolAccount, PoolProviderId } from '@/domain/quotaPool/types';
import type { AuthFileItem } from '@/types';
import { findPoolResetFile } from '../resetAccounts';

/**
 * The account's credential, when the server could not read this account and the hub says why: the
 * provider no longer accepts its refresh token. Nothing but signing in again brings it back.
 */
export function signInExpired(
  files: readonly AuthFileItem[] | undefined,
  instanceId: string | undefined,
  provider: PoolProviderId,
  account: Pick<PoolAccount, 'status' | 'sourceAccountId'>
): AuthFileItem | undefined {
  if (account.status !== 'error' || !files || !instanceId) return undefined;
  const file = findPoolResetFile(files, instanceId, provider, account.sourceAccountId);
  return file && authFileStatusWarning(file, 0)?.kind === 'signin_expired' ? file : undefined;
}
