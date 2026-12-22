import { useEffect, useState } from 'react';
import { IconAlertTriangle } from '@/components/ui/icons';
import { backupState, type BackupHealth } from '@/domain/backupHealth';
import { createBackupHealthApi } from '@/services/api/backupHealth';
import { useQuotaFormat } from './useQuotaFormat';

/** Nightly results change once a day; this only keeps a page left open from going stale. */
const POLL_MS = 10 * 60_000;

function useBackupHealth(): BackupHealth | null {
  const [health, setHealth] = useState<BackupHealth | null>(null);
  useEffect(() => {
    const api = createBackupHealthApi();
    const controller = new AbortController();
    const read = () =>
      api.get(controller.signal).then(
        (next) => {
          if (!controller.signal.aborted) setHealth(next);
        },
        // An older server has no such route, and a missed read keeps the last answer.
        () => {}
      );
    void read();
    const timer = setInterval(() => void read(), POLL_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, []);
  return health;
}

/** When the history was last copied off this machine, whether that copy restores, or why not. */
export function BackupFactView({ health, nowMs }: { health: BackupHealth; nowMs: number }) {
  const { t, date } = useQuotaFormat();
  const { backup, restoreCheck } = health;
  const state = backupState(backup, nowMs);
  const restore = backupState(restoreCheck, nowMs);
  const broken = state !== 'ok' || restore === 'failing';
  const last =
    backup.lastSuccessAtMs === null
      ? t('quota_pool.backup_never')
      : state === 'ok'
        ? date(backup.lastSuccessAtMs)
        : t(state === 'failing' ? 'quota_pool.backup_failing' : 'quota_pool.backup_overdue', {
            date: date(backup.lastSuccessAtMs),
          });
  // The reasons are the service's own fixed English text, like its log.
  const detail =
    state === 'failing'
      ? backup.lastError
      : restore === 'failing'
        ? [t('quota_pool.backup_restore_failed'), restoreCheck.lastError].filter(Boolean).join(': ')
        : state === 'ok' && restore === 'ok'
          ? t('quota_pool.backup_restore_ok')
          : null;
  return (
    <div data-backup={broken ? 'broken' : 'ok'}>
      <dt>{t('quota_pool.backup')}</dt>
      <dd>
        {broken && <IconAlertTriangle size={14} aria-hidden="true" />}
        {last}
        {detail && <small>{detail}</small>}
      </dd>
    </div>
  );
}

export function BackupFact({ nowMs }: { nowMs: number }) {
  const health = useBackupHealth();
  return health && <BackupFactView health={health} nowMs={nowMs} />;
}
