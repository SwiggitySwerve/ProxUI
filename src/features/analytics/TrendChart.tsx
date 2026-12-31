import { Fragment, useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { lineSegments, niceMaximum, smoothPath, timeTicks } from './chartGeometry';
import {
  analyticsCompact,
  analyticsNumber,
  analyticsShortTime,
  analyticsTime,
  analyticsTimeWithZone,
} from './format';
import { inRangeBucketTime, localDayStart } from '@/domain/analytics/timeZone';
import styles from './AnalyticsPage.module.scss';

export interface TrendSeries {
  key: string;
  label: string;
  /** CSS colour for the line; meaning is fixed per metric across the page. */
  color: string;
  dash?: keyof typeof DASH;
  currency?: boolean;
  /**
   * Series with the same lane key share that lane and its scale; `name` tells them apart in it.
   * The legend lists each name once, so a name keeps its colour and dash in every lane.
   */
  lane?: { key: string; label: string; name: string };
}
export interface TrendPoint {
  at: number;
  values: (number | null)[];
}

const FRAME = { left: 0, right: 1000, top: 10, bottom: 230 };
const TICKS = [1, 0.75, 0.5, 0.25, 0];
/** Lanes are short: top, middle and zero. */
const LANE_TICKS = [1, 0.5, 0];
const DASH = { dashed: '12 6', dotted: '2 6' };

/**
 * Several timeline series on one time axis. Series of different sizes or units each get a lane
 * with its own scale, so heights never compare across them; `sharedScale` (same unit) puts them
 * in one plot. A missing bucket or null value breaks the line instead of bridging it.
 */
export function TrendChart({
  title,
  series,
  points,
  from,
  to,
  interval,
  sharedScale = false,
  area = true,
  onSelect,
  zone = 'UTC',
  controls,
}: {
  title: string;
  series: TrendSeries[];
  points: TrendPoint[];
  from: number;
  to: number;
  interval: number;
  sharedScale?: boolean;
  /** Fill under the first series; only volumes read as an area, never durations. */
  area?: boolean;
  onSelect?: (at: number) => void;
  /** The page's time zone for labels and day ticks. */
  zone?: string;
  /** Choices about this chart, at the end of its header. */
  controls?: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const [inspected, setInspected] = useState<number | null>(null);
  const daily = interval >= 86_400_000;
  const frame = { ...FRAME, from, to, interval };
  // Axis maxima are rounded so the quarter ticks read as round values.
  const peak = (index: number) => Math.max(0, ...points.map((p) => p.values[index] ?? 0));
  /** The series drawn in each plot: one plot for all, or a lane per metric. */
  const plots = sharedScale
    ? [series.map((_, index) => index)]
    : [...new Set(series.map((s) => s.lane?.key ?? s.key))].map((key) =>
        series.flatMap((s, index) => ((s.lane?.key ?? s.key) === key ? [index] : []))
      );
  const scaleOf = (index: number) =>
    niceMaximum(Math.max(...plots.find((plot) => plot.includes(index))!.map(peak)));
  const lines = series.map((_, index) =>
    lineSegments(
      points.map((p) => ({ at: p.at, value: p.values[index] })),
      frame,
      scaleOf(index)
    )
  );
  const measured = series.map((_, index) => points.some((p) => p.values[index] !== null));
  const single = series.length === 1;
  const lanes = plots.length > 1;
  const grouped = series.some((s) => s.lane);
  const legend = grouped
    ? series.filter((s, index) => series.findIndex((o) => o.lane?.name === s.lane?.name) === index)
    : single || lanes
      ? []
      : series;
  const legendMeasured = (entry: TrendSeries) =>
    series.some(
      (s, index) => measured[index] && (grouped ? s.lane?.name === entry.lane?.name : s === entry)
    );
  // Area fill only reads as volume when runs are long; sparse charts keep lines and markers.
  const filled = (index: number) =>
    area && (lanes || index === 0) && lines[index].segments.some((segment) => segment.length > 2);
  const value = (index: number, v: number | null | undefined) =>
    analyticsNumber(v ?? null, i18n.language, series[index].currency);
  const labelAt = (at: number) => (daily ? at : inRangeBucketTime(at, from));
  const pointLabel = (point: TrendPoint) => {
    const at = labelAt(point.at);
    return `${analyticsTimeWithZone(at, i18n.language, zone)} · ${series
      .map((s, index) => `${s.label}: ${value(index, point.values[index])}`)
      .join(' · ')}`;
  };
  const current = points.find((p) => p.at === inspected);
  const anyMeasured = measured.some(Boolean);
  const ticksOf = lanes ? LANE_TICKS : TICKS;
  /** Under a lane's name: the values at the inspected time, else where the lane peaked. */
  const laneNote = (indexes: number[]) => {
    const known = indexes.filter((index) => measured[index]);
    if (!known.length) return t('analytics.no_data');
    if (current)
      return grouped
        ? known.map((index) => (
            <span key={series[index].key} className={styles.laneValue}>
              {`${series[index].lane!.name} ${analyticsCompact(current.values[index], i18n.language, series[index].currency)}`}
            </span>
          ))
        : value(known[0], current.values[known[0]]);
    const index = known.reduce((best, other) => (peak(other) > peak(best) ? other : best));
    const top = points.reduce((best, point) =>
      (point.values[index] ?? -Infinity) > (best.values[index] ?? -Infinity) ? point : best
    );
    const at = labelAt(top.at);
    return t('analytics.trend_peak', {
      value: analyticsCompact(top.values[index], i18n.language, series[index].currency),
      time: daily
        ? analyticsShortTime(at, i18n.language, true, zone)
        : analyticsTime(at, i18n.language, zone),
    });
  };
  const pct = (at: number) => ((at - from) / Math.max(1, to - from)) * 100;
  const ticks = timeTicks(from, to, interval, 6, zone);
  const tick = (index: number, fraction: number) => {
    const v = lines[index].maximum * fraction;
    if (series[index].currency && lines[index].maximum < 10_000) {
      // Enough decimals for the tick step: $2 steps need none, $2.50 steps need cents.
      const step = lines[index].maximum / (ticksOf.length - 1);
      let digits = 0;
      while (digits < 8 && Math.abs(step * 10 ** digits - Math.round(step * 10 ** digits)) > 1e-9)
        digits++;
      if (digits > 0) digits = Math.max(2, digits);
      return new Intl.NumberFormat(i18n.language, {
        style: 'currency',
        currency: 'USD',
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      }).format(v);
    }
    // One format per axis, so its ticks never mix 2,500 with 10K.
    return lines[index].maximum >= 10_000 && Math.abs(v) >= 1000
      ? analyticsCompact(v, i18n.language, series[index].currency)
      : analyticsNumber(v, i18n.language, series[index].currency);
  };
  return (
    <section className={`${styles.panel} ${styles.trend}`} aria-labelledby={id}>
      <div className={styles.trendHeader}>
        <h3 id={id}>{title}</h3>
        {legend.length > 0 && anyMeasured && (
          <ul className={styles.legend} aria-label={t('analytics.legend')}>
            {legend.map((s) => (
              <li key={s.key} data-empty={!legendMeasured(s)}>
                <svg viewBox="0 0 24 8" aria-hidden="true">
                  <line
                    x1="2"
                    y1="4"
                    x2="22"
                    y2="4"
                    style={{ stroke: s.color }}
                    strokeDasharray={s.dash ? DASH[s.dash] : undefined}
                  />
                </svg>
                {s.lane?.name ?? s.label}
                {!legendMeasured(s) && ` · ${t('analytics.no_data')}`}
              </li>
            ))}
          </ul>
        )}
        {controls}
      </div>
      {points.length === 0 ? (
        <p className={styles.muted}>{t('analytics.empty_chart')}</p>
      ) : (
        <>
          <div
            className={styles.trendPlot}
            data-lanes={lanes}
            data-empty={!anyMeasured}
            style={{ ['--lanes' as string]: plots.length }}
          >
            {plots.map((indexes, lane) => {
              const lead = indexes[0];
              const gradient = `${id}-fill-${lane}`;
              return (
                <Fragment key={series[lead].key}>
                  {lanes && (
                    <div
                      className={styles.laneHead}
                      style={{
                        ['--lane' as string]: lane,
                        // Provider lines are named in the legend; the lane itself has no colour.
                        ['--ink' as string]: grouped ? 'var(--border-hover)' : series[lead].color,
                      }}
                    >
                      <span>{series[lead].lane?.label ?? series[lead].label}</span>
                      <small>{laneNote(indexes)}</small>
                    </div>
                  )}
                  {/* The axis always keeps its gutter, so plots line up between charts. No measured
                      value means no scale to show: an all-zero axis would read as real zeros. */}
                  <div
                    className={styles.trendAxis}
                    style={{ ['--lane' as string]: lane }}
                    aria-hidden="true"
                  >
                    {indexes.some((index) => measured[index]) &&
                      ticksOf.map((fraction) => <span key={fraction}>{tick(lead, fraction)}</span>)}
                  </div>
                  <svg
                    viewBox={`0 0 ${FRAME.right} 240`}
                    preserveAspectRatio="none"
                    className={styles.trendSvg}
                    style={{ ['--lane' as string]: lane }}
                    aria-hidden="true"
                  >
                    <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
                      <stop
                        offset="0"
                        stopOpacity="0.32"
                        style={{ stopColor: series[lead].color }}
                      />
                      <stop
                        offset="1"
                        stopOpacity="0.02"
                        style={{ stopColor: series[lead].color }}
                      />
                    </linearGradient>
                    {ticksOf.map((fraction) => (
                      <line
                        key={fraction}
                        x1={FRAME.left}
                        x2={FRAME.right}
                        y1={FRAME.bottom - fraction * (FRAME.bottom - FRAME.top)}
                        y2={FRAME.bottom - fraction * (FRAME.bottom - FRAME.top)}
                        className={fraction === 0 ? styles.axis : styles.gridLine}
                        vectorEffect="non-scaling-stroke"
                      />
                    ))}
                    {indexes.map((index) =>
                      lines[index].segments.map((segment, part) => {
                        const path = smoothPath(segment);
                        return (
                          <g key={`${series[index].key}-${part}`}>
                            {filled(index) && segment.length > 1 && (
                              <path
                                d={`${path} L${segment[segment.length - 1][0]},${FRAME.bottom} L${segment[0][0]},${FRAME.bottom} Z`}
                                fill={`url(#${gradient})`}
                              />
                            )}
                            {segment.length > 1 && (
                              <path
                                d={path}
                                style={{ stroke: series[index].color }}
                                strokeDasharray={
                                  series[index].dash ? DASH[series[index].dash] : undefined
                                }
                                className={styles.trendLine}
                                vectorEffect="non-scaling-stroke"
                              />
                            )}
                            {/* Short runs and lone hours get a marker per reading, not a slope or stub. */}
                            {segment.length <= 2 &&
                              segment.map(([x, y]) => (
                                <path
                                  key={x}
                                  d={`M${x},${y} l0.01,0`}
                                  style={{ stroke: series[index].color }}
                                  className={styles.trendPoint}
                                  vectorEffect="non-scaling-stroke"
                                />
                              ))}
                          </g>
                        );
                      })
                    )}
                    {current &&
                      indexes.map((index) => {
                        const v = current.values[index];
                        return v === null ? null : (
                          <path
                            key={index}
                            d={`M${lines[index].x(current.at)},${lines[index].y(v)} l0.01,0`}
                            style={{ stroke: series[index].color }}
                            className={styles.trendDot}
                            vectorEffect="non-scaling-stroke"
                          />
                        );
                      })}
                  </svg>
                </Fragment>
              );
            })}
            {/* One layer over every lane: a time is one control, and its guide crosses them all. */}
            <svg
              viewBox={`0 0 ${FRAME.right} 240`}
              preserveAspectRatio="none"
              className={styles.trendHits}
              role="group"
              aria-labelledby={`${id}-title`}
              onMouseLeave={() => setInspected(null)}
            >
              <title id={`${id}-title`}>{title}</title>
              <desc>{t('analytics.trend_help')}</desc>
              {current && (
                <line
                  x1={lines[0].x(current.at)}
                  x2={lines[0].x(current.at)}
                  y1="0"
                  y2="240"
                  className={styles.guide}
                  vectorEffect="non-scaling-stroke"
                />
              )}
              {points.map((point) => {
                const left = inRangeBucketTime(point.at, from);
                const right = Math.min(to, point.at + interval);
                const x = ((left - from) / Math.max(1, to - from)) * FRAME.right;
                const width = Math.max(1, ((right - left) / Math.max(1, to - from)) * FRAME.right);
                return (
                  <rect
                    key={point.at}
                    x={x}
                    y="0"
                    width={width}
                    height="240"
                    fill="transparent"
                    className={styles.hit}
                    role={onSelect ? 'button' : 'img'}
                    tabIndex={onSelect ? 0 : undefined}
                    aria-label={pointLabel(point)}
                    onFocus={() => setInspected(point.at)}
                    onMouseEnter={() => setInspected(point.at)}
                    onClick={() => onSelect?.(point.at)}
                    onKeyDown={(event) => {
                      if (onSelect && (event.key === 'Enter' || event.key === ' ')) {
                        event.preventDefault();
                        onSelect(point.at);
                      }
                    }}
                  />
                );
              })}
            </svg>
            {/* Retained buckets with no measured values keep their drilldown and table. */}
            {!measured.some(Boolean) && (
              <p className={styles.trendNoValues}>{t('analytics.no_measured_values')}</p>
            )}
            <div className={styles.trendTime} aria-hidden="true">
              {ticks.map((at, index) => (
                <span
                  key={at}
                  style={{ left: `${pct(at)}%` }}
                  data-edge={pct(at) < 4 ? 'start' : pct(at) > 96 ? 'end' : undefined}
                  // Narrow screens keep the range ends and, on hourly axes, the date change.
                  // Daily ticks all fall on midnight, so they thin to every other label instead.
                  data-minor={
                    index > 0 &&
                    index < ticks.length - 1 &&
                    (daily ? index % 2 === 1 : localDayStart(zone, at) !== at)
                  }
                >
                  {/* Hourly axes name the day where it changes. */}
                  {analyticsShortTime(
                    at,
                    i18n.language,
                    daily || localDayStart(zone, at) === at,
                    zone
                  )}
                </span>
              ))}
            </div>
          </div>
          {anyMeasured && (
            <p className={styles.trendScale}>
              {!lanes && !sharedScale
                ? t('analytics.trend_gaps')
                : sharedScale
                  ? t('analytics.trend_shared_scale')
                  : t('analytics.trend_own_scale')}
            </p>
          )}
          <output className={styles.chartReadout} aria-live="polite">
            {current
              ? pointLabel(current)
              : anyMeasured
                ? t(onSelect ? 'analytics.trend_hint' : 'analytics.trend_reference_hint')
                : null}
          </output>
          <details className={styles.readout}>
            <summary>{t('analytics.table_alternative')}</summary>
            <div className={styles.tableScroll} tabIndex={0} role="region" aria-label={title}>
              <table>
                <caption className={styles.srOnly}>{title}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('analytics.bucket_category')}</th>
                    {series.map((s) => (
                      <th scope="col" key={s.key}>
                        {s.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {points.map((point) => (
                    <tr key={point.at}>
                      <th scope="row">
                        {onSelect ? (
                          <button
                            type="button"
                            className={styles.textButton}
                            onClick={() => onSelect(point.at)}
                          >
                            {analyticsTimeWithZone(labelAt(point.at), i18n.language, zone)}
                          </button>
                        ) : (
                          analyticsTimeWithZone(labelAt(point.at), i18n.language, zone)
                        )}
                      </th>
                      {series.map((s, index) => (
                        <td key={s.key}>{value(index, point.values[index])}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </section>
  );
}
