import { fitTickLabels, hourTicks, midnights, tickAnchor } from './chartGeometry';
import { formatPoolTick } from './presentation';
import styles from './QuotaPoolPage.module.scss';

interface ChartXAxisProps {
  fromMs: number;
  toMs: number;
  x: (atMs: number) => number;
  frame: { left: number; right: number; top: number; bottom: number };
  /** Baseline of the date labels. */
  labelY: number;
  /** Whole-hour ticks (ranges up to a couple of days) instead of a label per day. */
  hourly: boolean;
  /** Most hour ticks to draw; day labels are thinned by their measured width instead. */
  tickCount: number;
  locale: string;
}

/** A line at every midnight, hairlines between hours on short ranges, and date labels that fit. */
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
  const hours = hourly ? hourTicks(fromMs, toMs, tickCount) : [];
  const labels = fitTickLabels(
    (hourly ? hours : days).map((at) => {
      const text = formatPoolTick(at, locale, hourly);
      return { at, text, px: x(at), width: text.length * 8 };
    }),
    frame.left,
    frame.right
  );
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
        {hours
          .filter((at) => new Date(at).getHours() !== 0)
          .map((at) => (
            <line key={at} x1={x(at)} x2={x(at)} y1={frame.top} y2={frame.bottom} />
          ))}
        {labels.map(({ at, text, px }) => (
          <text key={at} x={px} y={labelY} textAnchor={tickAnchor(px, frame.left, frame.right)}>
            {text}
          </text>
        ))}
      </g>
    </>
  );
}
