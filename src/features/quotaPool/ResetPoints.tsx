import { useQuotaFormat } from './useQuotaFormat';
import v from './QuotaViews.module.scss';

/** What a reset does to a balance: the forecast points before it and after it. */
export function ResetPoints({
  before,
  after,
  gain,
  bare = false,
}: {
  before: number | null | undefined;
  after: number | null | undefined;
  /** Shown alone when the forecast doesn't reach the reset. */
  gain?: number | null;
  /** Under a heading that already says points. */
  bare?: boolean;
}) {
  const { t, number } = useQuotaFormat();
  if (before == null || after == null)
    return gain ? <span className={v.step}>+{number(Math.round(gain))}</span> : null;
  const sides = { before: number(Math.round(before)), after: number(Math.round(after)) };
  return (
    <span className={v.step}>
      {bare ? `${sides.before} → ${sides.after}` : t('quota_pool.reset_step', sides)}
    </span>
  );
}
