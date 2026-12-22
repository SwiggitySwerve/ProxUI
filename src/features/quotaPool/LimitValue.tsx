import type { ReactNode } from 'react';
import { IconAlertTriangle } from '@/components/ui/icons';
import { isLowQuota } from './presentation';
import { useQuotaFormat } from './useQuotaFormat';
import styles from './QuotaPoolPage.module.scss';
import v from './QuotaViews.module.scss';

/** A remaining percentage; a low one carries a mark and a word, so colour never says it alone. */
export function LimitValue({ percent }: { percent: number }) {
  const { t, percent: format } = useQuotaFormat();
  const low = isLowQuota(percent);
  return (
    <span className={v.value} data-low={low || undefined}>
      {low && (
        <>
          <IconAlertTriangle size={13} aria-hidden="true" />
          <span className={styles.srOnly}>{t('quota_pool.limit_low')} </span>
        </>
      )}
      {format(percent)}
    </span>
  );
}

/** A bar for a percentage shown beside it; without a reading the track is dashed, never 0%. */
export function QuotaBar({ percent }: { percent: number | null }) {
  return (
    <span
      className={v.bar}
      data-low={isLowQuota(percent) || undefined}
      data-empty={percent === null || undefined}
      aria-hidden="true"
    >
      {percent !== null && <i style={{ width: `${Math.max(0, Math.min(100, percent))}%` }} />}
    </span>
  );
}

/** The value and its bar, as one cell. */
export function QuotaMeter({ percent }: { percent: number }) {
  return (
    <span className={v.meter}>
      <LimitValue percent={percent} />
      <QuotaBar percent={percent} />
    </span>
  );
}

/** One table cell. Its heading is hidden from screen readers, so the cell names itself. */
export function Cell({
  name,
  label,
  children,
}: {
  name: 'account' | 'left' | 'points' | 'burn' | 'runs' | 'reset' | 'after' | 'limits' | 'manual';
  label?: ReactNode;
  children: ReactNode;
}) {
  return (
    <span className={v.cell} data-cell={name}>
      {label && <span className={v.cellLabel}>{label} </span>}
      {children}
    </span>
  );
}
