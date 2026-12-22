// What the browser may know about the nightly backup: when it last worked, and why it last failed.
import { readFile } from 'node:fs/promises';
import type { BackupHealth, BackupOutcome } from '../src/domain/backupHealth';
import type { SourceManifest } from '../src/domain/providerSources/types';
import { isRecord } from '../src/utils/helpers';
import { authorized } from './http/auth';
import { readJson } from './http/readJson';

const json = (value: unknown, status = 200) =>
  Response.json(value, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });

function outcome(value: unknown): BackupOutcome {
  if (!isRecord(value)) return { lastSuccessAtMs: null, lastFailureAtMs: null, lastError: null };
  const ms = (seconds: unknown) =>
    typeof seconds === 'number' && Number.isFinite(seconds) ? Math.round(seconds * 1000) : null;
  return {
    lastSuccessAtMs: ms(value.last_success_seconds),
    lastFailureAtMs: ms(value.last_failure_seconds),
    lastError: typeof value.last_error === 'string' ? value.last_error : null,
  };
}

/** `GET /v1/backups`: prox-usage's stored job outcomes, without its jobs, counters or tokens. */
export function createBackupHealthHandler(
  manifest: SourceManifest,
  fetcher: typeof fetch = fetch,
  readKey = async (path: string) => (await readFile(path, 'utf8')).trim()
) {
  return async (request: Request): Promise<Response> => {
    try {
      if (!authorized(request, manifest.history.managementKeyFile))
        return json({ error: 'Unauthorized' }, 401);
    } catch {
      return json({ error: 'Management authentication unavailable' }, 503);
    }
    if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);
    const config = manifest.analytics;
    if (!config) return json({ error: 'Usage collection is not configured' }, 503);
    try {
      const response = await fetcher(new URL('/v1/jobs', config.upstreamOrigin), {
        headers: { Authorization: `Bearer ${await readKey(config.adminKeyFile)}` },
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error('Usage service unavailable');
      }
      const body = await readJson(response.body, 256 * 1024);
      if (!isRecord(body) || !isRecord(body.outcomes)) throw new Error('No job outcomes');
      const health: BackupHealth = {
        backup: outcome(body.outcomes.backup),
        restoreCheck: outcome(body.outcomes['restore-check']),
      };
      return json(health);
    } catch {
      return json({ error: 'Backup status is temporarily unavailable' }, 503);
    }
  };
}
