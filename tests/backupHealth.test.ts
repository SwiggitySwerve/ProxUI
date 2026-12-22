import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createBackupHealthHandler } from '../server/backupHealth';
import {
  BACKUP_OVERDUE_MS,
  backupState,
  type BackupHealth,
  type BackupOutcome,
} from '../src/domain/backupHealth';
import type { SourceManifest } from '../src/domain/providerSources/types';
import { BackupFactView } from '../src/features/quotaPool/BackupFact';
import i18n from '../src/i18n/index';

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

const NOW = Date.UTC(2026, 11, 22, 12);
const HOUR = 3_600_000;
const outcome = (
  success: number | null,
  failure: number | null = null,
  lastError: string | null = null
): BackupOutcome => ({ lastSuccessAtMs: success, lastFailureAtMs: failure, lastError });

test('a nightly step is failing, overdue, never run or fine', () => {
  expect(backupState(outcome(null), NOW)).toBe('never');
  expect(backupState(outcome(null, NOW), NOW)).toBe('failing');
  expect(backupState(outcome(NOW - HOUR, NOW), NOW)).toBe('failing');
  expect(backupState(outcome(NOW - HOUR, NOW - 2 * HOUR), NOW)).toBe('ok');
  expect(backupState(outcome(NOW - BACKUP_OVERDUE_MS), NOW)).toBe('ok');
  expect(backupState(outcome(NOW - BACKUP_OVERDUE_MS - 1), NOW)).toBe('overdue');
});

describe('GET /v1/backups', () => {
  function handler(upstream: () => Response | Promise<Response>) {
    const root = mkdtempSync(join(tmpdir(), 'prox-backup-health-'));
    roots.push(root);
    const managementKeyFile = join(root, 'key');
    writeFileSync(managementKeyFile, 'synthetic-management-key');
    const seen: { url: string; authorization: string | null }[] = [];
    const manifest = {
      history: { managementKeyFile },
      analytics: { upstreamOrigin: 'http://127.0.0.1:9', adminKeyFile: '/synthetic/admin' },
    } as unknown as SourceManifest;
    const handle = createBackupHealthHandler(
      manifest,
      (async (url: URL, init: RequestInit) => {
        seen.push({
          url: String(url),
          authorization: new Headers(init.headers).get('authorization'),
        });
        return upstream();
      }) as unknown as typeof fetch,
      async () => 'synthetic-admin-key'
    );
    const call = (key = 'synthetic-management-key', method = 'GET') =>
      handle(
        new Request('http://127.0.0.1/v1/backups', {
          method,
          headers: { Authorization: `Bearer ${key}` },
        })
      );
    return { call, seen };
  }

  test('serves only the two outcomes, to a signed-in caller', async () => {
    const f = handler(() =>
      Response.json({
        job: { id: 1, clientToken: 'private-token' },
        outcomes: {
          backup: {
            last_success_seconds: 1765945000.5,
            last_failure_seconds: 1766379256,
            last_error: 'Usage backup upload stalled',
          },
          prune: { last_success_seconds: 1 },
        },
      })
    );
    expect((await f.call('wrong')).status).toBe(401);
    expect((await f.call(undefined, 'POST')).status).toBe(405);
    expect(f.seen).toEqual([]);
    const response = await f.call();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      backup: {
        lastSuccessAtMs: 1765945000500,
        lastFailureAtMs: 1766379256000,
        lastError: 'Usage backup upload stalled',
      },
      restoreCheck: { lastSuccessAtMs: null, lastFailureAtMs: null, lastError: null },
    });
    expect(f.seen).toEqual([
      { url: 'http://127.0.0.1:9/v1/jobs', authorization: 'Bearer synthetic-admin-key' },
    ]);
  });

  test('an unreachable, failing or older usage service is unavailable, never "no backup"', async () => {
    for (const upstream of [
      () => Promise.reject(new Error('http://secret.example')),
      () => new Response('no', { status: 500 }),
      () => Response.json({ job: null }),
    ]) {
      const response = await handler(upstream).call();
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain('secret');
    }
  });
});

describe('the History backup fact', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en');
  });
  const markup = (health: BackupHealth) =>
    renderToStaticMarkup(createElement(BackupFactView, { health, nowMs: NOW }));

  test('a good copy that restores reads as fine', () => {
    const html = markup({ backup: outcome(NOW - HOUR), restoreCheck: outcome(NOW - HOUR) });
    expect(html).toContain('data-backup="ok"');
    expect(html).toContain('Test restore passed');
    expect(html).not.toContain('<svg');
  });

  test('a failing backup says so, with the last good copy and the reason', () => {
    const html = markup({
      backup: outcome(NOW - 100 * HOUR, NOW - HOUR, 'Usage backup upload stalled'),
      restoreCheck: outcome(NOW - 100 * HOUR),
    });
    expect(html).toContain('data-backup="broken"');
    expect(html).toContain('Failing. Last good copy');
    expect(html).toContain('Usage backup upload stalled');
    expect(html).not.toContain('Test restore passed');
  });

  test('a copy that does not restore is a problem too', () => {
    const html = markup({
      backup: outcome(NOW - HOUR),
      restoreCheck: outcome(null, NOW - HOUR, 'integrity_check failed'),
    });
    expect(html).toContain('data-backup="broken"');
    expect(html).toContain('Test restore failed: integrity_check failed');
  });

  test('overdue and never-run backups are not dressed up as good', () => {
    const none = outcome(null);
    expect(markup({ backup: outcome(NOW - 100 * HOUR), restoreCheck: none })).toContain('Overdue.');
    const never = markup({ backup: none, restoreCheck: none });
    expect(never).toContain('None yet');
    expect(never).toContain('data-backup="broken"');
  });
});
