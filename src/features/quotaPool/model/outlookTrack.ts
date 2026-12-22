import type { PoolDashboard } from '@/domain/quotaPool/types';
import { DAY_MS } from '@/utils/time/durations';
import type { Outlook } from './outlook';

export interface TrackRange {
  fromMs: number;
  toMs: number;
}

/**
 * The summary's time scale: now to a week ahead, which holds one weekly reset of every account, or
 * a day ahead for the 5-hour quota. Null while the page shows dates that don't start from now.
 */
export function trackRange(
  dashboard: Pick<PoolDashboard, 'nowMs' | 'fromMs' | 'toMs' | 'window'>
): TrackRange | null {
  const { nowMs, fromMs, toMs, window } = dashboard;
  if (nowMs < fromMs || toMs - nowMs < DAY_MS) return null;
  return { fromMs: nowMs, toMs: Math.min(toMs, nowMs + (window === 'weekly' ? 7 : 1) * DAY_MS) };
}

/** The stretches with quota left; everything between them is empty. */
export function filledSpans(gaps: Outlook['gaps'], range: TrackRange): [number, number][] {
  const spans: [number, number][] = [];
  let start: number | null = range.fromMs;
  for (const gap of gaps) {
    if (start !== null && start < range.toMs && gap.emptyAtMs > start)
      spans.push([start, Math.min(gap.emptyAtMs, range.toMs)]);
    start = gap.backAtMs;
  }
  if (start !== null && start < range.toMs) spans.push([start, range.toMs]);
  return spans;
}

export interface TrackLabel {
  px: number;
  /** Widths of what the label can say, longest first. */
  widths: readonly number[];
  /** Placed only in the room the main labels leave. */
  minor?: boolean;
}

/** Which wording is shown, and whether it ends at its moment because it would pass the edge. */
export interface PlacedLabel {
  size: number;
  end: boolean;
}

/**
 * One line of labels that never touch. As many as fit get their shortest wording, then each grows
 * into the room left, soonest first. A label with no room at all is null.
 */
export function placeLabels(labels: readonly TrackLabel[], width: number, gap = 10) {
  const boxes = new Map<number, [number, number]>();
  const placed: (PlacedLabel | null)[] = labels.map(() => null);
  const put = (index: number, size: number) => {
    const { px, widths } = labels[index];
    const own = widths[size];
    const end = px + own > width;
    const from = end ? px - own : px;
    const touches = [...boxes].some(
      ([other, [a, b]]) => other !== index && from < b + gap && from + own + gap > a
    );
    if (from < 0 || touches) return false;
    boxes.set(index, [from, from + own]);
    placed[index] = { size, end };
    return true;
  };
  for (const minor of [false, true]) {
    const group = labels.flatMap((label, index) => (!!label.minor === minor ? [index] : []));
    for (const index of group) put(index, labels[index].widths.length - 1);
    for (const index of group)
      if (placed[index]) labels[index].widths.some((_, size) => put(index, size));
  }
  return placed;
}
