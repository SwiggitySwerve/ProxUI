import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_RANGE_DAYS } from '@/domain/analytics/rangeLimits';
import { Button } from '@/components/ui/Button';
import { IconCalendar } from '@/components/ui/icons';
import { customDayCount, type CustomDays } from './queryState';
import { analyticsDays } from './format';
import styles from './AnalyticsPage.module.scss';

/** The Custom pill: opens two date fields; both chosen days are included whole. */
export function DateRangePicker({
  applied,
  initial,
  today,
  zoneLabel,
  onApply,
}: {
  /** The custom range on screen, or null while a preset is shown. */
  applied: CustomDays | null;
  /** Days the fields open on. */
  initial: CustomDays;
  /** Last day that can be picked, in the page's zone. */
  today: string;
  zoneLabel: string;
  onApply: (days: CustomDays) => void;
}) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState<CustomDays | null>(null);
  const open = draft !== null;
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setDraft(null);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  const close = () => {
    setDraft(null);
    trigger.current?.focus();
  };
  const count = draft && customDayCount(draft.from, draft.to);
  const valid = count !== null && count <= MAX_RANGE_DAYS.day;
  const label = t('analytics.ranges.custom');
  return (
    <div
      ref={root}
      className={styles.customRange}
      onBlur={(event) => {
        // Tabbing on closes the panel; the browser's own calendar reports no target and keeps it.
        const next = event.relatedTarget;
        if (next && !event.currentTarget.contains(next)) setDraft(null);
      }}
      onKeyDown={(event) => {
        if (open && event.key === 'Escape') {
          event.stopPropagation();
          close();
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        aria-pressed={applied !== null}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setDraft(open ? null : (applied ?? initial))}
      >
        <IconCalendar size={13} aria-hidden="true" />
        {applied ? (
          <>
            <span className={styles.srOnly}>{label}: </span>
            {analyticsDays(applied, i18n.language)}
          </>
        ) : (
          label
        )}
      </button>
      {draft && (
        <form
          role="dialog"
          aria-label={t('analytics.custom.title')}
          className={styles.customPanel}
          onSubmit={(event) => {
            event.preventDefault();
            if (!valid) return;
            onApply(draft);
            close();
          }}
        >
          <div className={styles.customFields}>
            {(['from', 'to'] as const).map((end) => (
              <label key={end}>
                {t(`analytics.custom.${end}`)}
                <input
                  type="date"
                  required
                  autoFocus={end === 'from'}
                  max={today}
                  value={draft[end]}
                  aria-describedby={`${id}-summary`}
                  onChange={(event) => setDraft({ ...draft, [end]: event.target.value })}
                />
              </label>
            ))}
          </div>
          <p id={`${id}-summary`} role="status" data-invalid={!valid}>
            {count === null
              ? t('analytics.custom.invalid')
              : valid
                ? `${t('analytics.custom.days', { count })} · ${zoneLabel}`
                : t('analytics.custom.too_long', { count: MAX_RANGE_DAYS.day })}
          </p>
          <div className={styles.customActions}>
            <Button type="button" variant="secondary" size="sm" onClick={close}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" variant="primary" size="sm" disabled={!valid}>
              {t('analytics.apply')}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
