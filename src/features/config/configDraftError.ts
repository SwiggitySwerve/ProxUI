import type { TFunction } from 'i18next';
import { ConfigDraftConflictError } from '@/services/api/configPatch';

export function configDraftErrorMessage(t: TFunction, error: unknown) {
  if (error instanceof ConfigDraftConflictError)
    return t(`config_management.${error.reason}`, { path: error.path.join('.') });
  return error instanceof Error ? error.message : t('config_management.visual_mode_save_blocked');
}
