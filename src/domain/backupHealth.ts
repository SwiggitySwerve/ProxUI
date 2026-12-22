/** The last results of one nightly step; `lastError` says why `lastFailureAtMs` failed. */
export interface BackupOutcome {
  lastSuccessAtMs: number | null;
  lastFailureAtMs: number | null;
  lastError: string | null;
}

/** `GET /prox/backups`. */
export interface BackupHealth {
  backup: BackupOutcome;
  /** The newest backup, restored and compared with the live database. */
  restoreCheck: BackupOutcome;
}

/** Nightly, so a day and a half without one is a missed night. */
export const BACKUP_OVERDUE_MS = 36 * 60 * 60 * 1000;

export type BackupState = 'ok' | 'failing' | 'overdue' | 'never';

/** Whether a nightly step can be relied on now. */
export function backupState(outcome: BackupOutcome, nowMs: number): BackupState {
  const { lastSuccessAtMs, lastFailureAtMs } = outcome;
  if (lastFailureAtMs !== null && lastFailureAtMs > (lastSuccessAtMs ?? 0)) return 'failing';
  if (lastSuccessAtMs === null) return 'never';
  return nowMs - lastSuccessAtMs > BACKUP_OVERDUE_MS ? 'overdue' : 'ok';
}
