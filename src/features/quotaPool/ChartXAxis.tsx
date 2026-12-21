import { useLayoutEffect, useRef, useState } from 'react';
import { fitTickLabels, hourTicks, midnights, tickAnchor } from './chartGeometry';
import { formatPoolTick } from './presentation';
import styles from './QuotaPoolPage.module.scss';

interface ChartXAxisProps {
  fromMs: number;
  toMs: number;
  x: (atMs: number) => number;
  frame: { left: number; right: number; top: number; bottom: number };
  /** Baseline of the date labels; without one the axis is lines only. */
  labelY?: number;
  /** Whole-hour ticks (ranges up to a couple of days) instead of a label per day. */
  hourly: boolean;
  /** Most hour ticks to draw; day labels are thinned by their measured width instead. */
  tickCount: number;
  locale: string;
}

/**
 * A line at every midnight, hairlines between hours on short ranges, and the labels that fit. Dates
 * come first and hour labels fill the gaps they leave. Every candidate label is in the DOM so its
 * rendered width can be measured; the ones that do not fit are hidden.
 */
export function ChartXAxis({
  fromMs,
  toMs,
  x,
  frame,
  labelY,
  hourly,
  tickCount,
  locale,
}: ChartXAxisProps) {
  const days = midnights(fromMs, toMs);
  const dayStarts = new Set(days);
  // Hours that are not a day's start. A skipped midnight (a DST gap) starts its day at 1 AM.
  const hours = (hourly ? hourTicks(fromMs, toMs, tickCount) : []).filter(
    (at) => !dayStarts.has(at)
  );
  const nodes = useRef(new Map<number, SVGTextElement>());
  const [widths, setWidths] = useState<Record<number, number>>({});
  useLayoutEffect(() => {
    const next: Record<number, number> = {};
    let changed = false;
    for (const [at, node] of nodes.current) {
      const width = node.getComputedTextLength?.();
      if (!width) continue;
      next[at] = width;
      if (Math.abs((widths[at] ?? -1) - width) > 0.5) changed = true;
    }
    if (changed) setWidths(next);
    // Widths change with the labels shown (range, locale, mode) and the font size (plot width).
  }, [widths, fromMs, toMs, locale, hourly, tickCount, frame.right]);
  // Dates first, so an hour label never crowds one out.
  const candidates = (labelY === undefined ? [] : [...days, ...hours]).map((at) => {
    const text = formatPoolTick(at, locale, hourly && !dayStarts.has(at));
    // Until the label is measured, guess; a measured width replaces it before the first paint.
    return { at, text, px: x(at), width: widths[at] ?? text.length * 7 };
  });
  const shown = new Set(fitTickLabels(candidates, frame.left, frame.right).map(({ at }) => at));
  return (
    <>
      {days.map((at) => (
        <line
          key={`day-${at}`}
          className={styles.dayLine}
          x1={x(at)}
          x2={x(at)}
          y1={frame.top}
          y2={frame.bottom}
        />
      ))}
      <g className={styles.grid}>
        {hours.map((at) => (
          <line key={at} x1={x(at)} x2={x(at)} y1={frame.top} y2={frame.bottom} />
        ))}
        {candidates.map(({ at, text, px }) => (
          <text
            key={at}
            ref={(node) => {
              if (node) nodes.current.set(at, node);
              else nodes.current.delete(at);
            }}
            x={px}
            y={labelY}
            textAnchor={tickAnchor(px, frame.left, frame.right)}
            visibility={shown.has(at) ? undefined : 'hidden'}
          >
            {text}
          </text>
        ))}
      </g>
    </>
  );
}
