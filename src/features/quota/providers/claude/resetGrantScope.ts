import { createApiCallApi } from '@/services/api/apiCall';
import {
  AnthropicResetGrantError,
  readClaudeOrganization,
  readClaudeResetGrants,
  type AnthropicResetGrantStatus,
} from '@/services/api/claudeResetGrants';
import { isRecord } from '@/utils/helpers';
import type { SourceOwner, SourceSession } from '@/services/api/sourceSession';
import { refreshPoolAccountAfterReset } from '@/features/quotaPool/accountSync';
import { poolSourceAccountId } from '@/features/quotaPool/resetAccounts';
import { claimResetOnServer, claudeClaimCode } from '../serverResets';
import { ResetGrantPreflightError as SessionPreflightError } from './resetGrantOperations';
import { createQuotaPoolApi } from '@/services/api/quotaPool';
import {
  createResetGrantJournal,
  createResetGrantOperations,
  ResetGrantPreflightError,
  type ResetGrantJournal,
} from './resetGrantOperations';
import { createResetGrantReader } from './resetGrantReads';
import { generateResetGrantRequestId } from './resetGrantRequestId';

export interface ResetGrantScope {
  current: () => boolean;
  revision: () => number;
  /** A live hub read: only for an account the history server does not serve. */
  read: ReturnType<typeof createResetGrantReader>;
  /** The history server's grants for a served account (`serverGrants`). */
  serverRead: ReturnType<typeof createResetGrantReader>;
  operations: ReturnType<typeof createResetGrantOperations>;
}

const journals = new WeakMap<SourceOwner, ResetGrantJournal>();
const scopes = new WeakMap<SourceSession, ResetGrantScope>();
/** Share ambiguous-operation journals across cards/pages, only within their owner.
 * The journal belongs to the authenticated owner so leaving a page keeps it; currentness
 * and requests stay bound to each page's own lease. */
export function createSourceResetGrants(session: SourceSession): ResetGrantScope {
  const existing = scopes.get(session);
  if (existing) return existing;
  let journal = journals.get(session.owner);
  if (!journal) {
    journal = createResetGrantJournal();
    journals.set(session.owner, journal);
  }
  const api = createApiCallApi(session);
  const current = () => {
    try {
      session.assertCurrent();
      return true;
    } catch {
      return false;
    }
  };
  // Constant per owner so a claim interrupted by closing its page still releases its key.
  const revision = () => session.owner.sourceGeneration;
  const read = (authIndex: string) => readClaudeResetGrants(authIndex, api);
  const serverRead = (authIndex: string) =>
    serverGrants(poolSourceAccountId(session.owner.instanceId, 'claude', authIndex));
  const operations = createResetGrantOperations(
    {
      revision,
      // Every claim is sent and checked again by the history server, so the page checks against
      // the grants the server holds: Anthropic answers usage reads close together with 429.
      readStatus: serverRead,
      readOrganization: (authIndex) => readClaudeOrganization(authIndex, api),
      // The server spends the grant (it reads the organization itself), records the claim and
      // clears the hub's cooldown; the page's own organization read only pins its retries.
      claim: async (authIndex, _organization, grantId, requestId) => {
        // The history server is not session-bound: never send for a connection the page left.
        if (!current()) throw new SessionPreflightError('operation', 'session');
        return claudeClaimCode(
          (
            await claimResetOnServer(createQuotaPoolApi(), {
              accountId: poolSourceAccountId(session.owner.instanceId, 'claude', authIndex),
              grantId,
              clientRequestId: requestId,
            })
          ).outcome
        );
      },
      now: () => Date.now(),
      requestId: generateResetGrantRequestId,
    },
    journal
  );
  const scope: ResetGrantScope = {
    current,
    revision,
    read: createResetGrantReader({ revision, read }),
    serverRead: createResetGrantReader({ revision, read: serverRead }),
    operations: {
      ...operations,
      // Every page claims through here, so a claim re-reads its account on the history server
      // whichever page made it. A refusal before the claim was sent changed nothing.
      run: async (...args: Parameters<typeof operations.run>) => {
        const history = createQuotaPoolApi();
        let sent = true;
        try {
          return await operations.run(...args);
        } catch (error) {
          if (error instanceof ResetGrantPreflightError) sent = false;
          throw error;
        } finally {
          if (sent) void refreshPoolAccountAfterReset(session.owner, 'claude', args[1], history);
        }
      },
    },
  };
  scopes.set(session, scope);
  return scope;
}

/**
 * The grants the history server holds for one account (`GET /v1/resets/grants`): its current
 * reading, or one read it makes and records. A 429 it was given stays a rate-limit failure.
 */
async function serverGrants(accountId: string) {
  let answer: unknown;
  try {
    answer = await createQuotaPoolApi().resetGrants(accountId);
  } catch (error) {
    const details = isRecord(error) && isRecord(error.details) ? error.details : {};
    throw new AnthropicResetGrantError(
      details.reason === 'rate_limited' ? 'rate_limited' : 'upstream'
    );
  }
  const status = isRecord(answer) ? answer.status : undefined;
  if (!isRecord(status) || typeof status.eligible !== 'boolean' || !Array.isArray(status.grants))
    throw new AnthropicResetGrantError('malformed');
  return status as unknown as AnthropicResetGrantStatus;
}
