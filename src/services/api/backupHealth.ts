import type { BackupHealth } from '@/domain/backupHealth';
import { apiClient } from './client';

/** Pinned to the connection it was made on, so an answer never crosses a switch. */
export function createBackupHealthApi() {
  const client = apiClient.captureConnection();
  return {
    get: (signal: AbortSignal) => client.get<BackupHealth>('/prox/backups', { signal }),
  };
}
