import { useTranslation } from 'react-i18next';
import type { AccountQuotaWindow, PoolWindow } from '@/domain/quotaPool/types';
import {
  formatPoolDate,
  formatPoolDuration,
  formatPoolMoment,
  formatPoolNumber,
  formatPoolPercent,
} from './presentation';
import { quotaWindowLabel } from './providerPresentation';

/** The page's formats in the reader's language, so every layout writes one value one way. */
export function useQuotaFormat() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  return {
    t,
    locale,
    number: (value: number | null) => formatPoolNumber(value, locale),
    percent: (value: number) => formatPoolPercent(value, locale),
    /** Date and time with its timezone, for facts read on their own. */
    date: (value: number | null) => formatPoolDate(value, locale),
    /** Date and time without the timezone, for tables and lanes. */
    moment: (value: number | null) => formatPoolMoment(value, locale),
    day: (value: number) => formatPoolDate(value, locale, true),
    duration: (ms: number) => formatPoolDuration(ms, locale),
    windowName: (window: PoolWindow) =>
      t(`quota_pool.${window === 'weekly' ? 'weekly' : 'five_hour'}`),
    /** A limit's short name: the account-wide limits by their window, any other by its own. */
    limitName: (limit: AccountQuotaWindow) =>
      limit.id === 'five-hour'
        ? t('quota_pool.five_hour')
        : limit.id === 'weekly' || limit.id === 'seven-day'
          ? t('quota_pool.weekly')
          : quotaWindowLabel(t, limit),
  };
}
