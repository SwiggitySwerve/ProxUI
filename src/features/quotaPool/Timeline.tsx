import {
  createContext,
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type { PoolAccount, PoolDashboard, PoolTrace, QuotaPool } from '@/domain/quotaPool/types';
import { HOUR_MS } from '@/utils/time/durations';
import {
  chartGeometry,
  chartSamples,
  fitTickLabels,
  inRange,
  tickAnchor,
  viewRange,
  type ChartMode,
} from './chartGeometry';
import { ChartXAxis } from './ChartXAxis';
import {
  accountSlope,
  SLOPE_BOTTOM,
  SLOPE_HEIGHT,
  SLOPE_TOP,
  slopeLabels,
} from './model/accountSlope';
import { traceAt } from './model/timeline';
import { PoolTracePaths } from './PoolTracePaths';
import { poolKey } from './poolOrder';
import { poolProviderLabel, poolProviderStyle } from './providerPresentation';
import { useElementWidth } from './useElementWidth';
import { useQuotaFormat } from './useQuotaFormat';
import styles from './QuotaPoolPage.module.scss';
import v from './QuotaViews.module.scss';

/** The one time axis every lane draws on. */
interface Scale {
  width: number;
  fromMs: number;
  toMs: number;
  nowMs: number;
  mode: ChartMode;
}
const TimelineScale = createContext<Scale>({
  width: 860,
  fromMs: 0,
  toMs: 1,
  nowMs: 0,
  mode: 'remaining',
});
const toX = (scale: Scale, atMs: number) =>
  ((atMs - scale.fromMs) / Math.max(1, scale.toMs - scale.fromMs)) * scale.width;

const READOUT_WIDTH = 224;
const READOUT_HEIGHT = 150;
const READOUT_TOP = 26;
/** How far a finger moves before it is reading a chart rather than tapping it. */
const DRAG_PX = 8;

/**
 * Lanes on one time axis, read together at one moment by pointer, touch or keyboard. A finger reads
 * only while it is dragged sideways along a chart: taps open accounts and up-and-down scrolls.
 */
export function TimelineView({
  pools,
  total,
  dashboard,
  mode,
  label,
  children,
}: {
  pools: readonly QuotaPool[];
  total: PoolTrace | null | undefined;
  dashboard: PoolDashboard;
  mode: ChartMode;
  label: string;
  /** The lanes. They don't depend on the moment being read, so moving it re-renders none of them. */
  children: ReactNode;
}) {
  const { t, number, moment } = useQuotaFormat();
  const [plotRef, width] = useElementWidth<HTMLDivElement>(860);
  const [atMs, setAtMs] = useState<number | null>(null);
  // The app's own scroll containers stop anything sticking, so the readout stays by the pointer.
  const [readoutTop, setReadoutTop] = useState(READOUT_TOP);
  const [touch, setTouch] = useState(false);
  const dragFrom = useRef<number | null>(null);
  const { fromMs, toMs } = viewRange(dashboard, mode);
  const { nowMs } = dashboard;
  const scale = useMemo<Scale>(
    () => ({ width, fromMs, toMs, nowMs, mode }),
    [width, fromMs, toMs, nowMs, mode]
  );
  const readAt = (event: PointerEvent) => {
    const plot = plotRef.current?.getBoundingClientRect();
    if (!plot?.width || !(event.target instanceof Element)) return;
    const x = event.clientX - plot.left;
    const reads =
      x >= 0 && x <= plot.width && event.target.closest('details > :not(summary)') === null;
    if (reads)
      setReadoutTop(
        Math.max(
          READOUT_TOP,
          Math.min(event.clientY - plot.top - READOUT_HEIGHT / 2, plot.height - READOUT_HEIGHT)
        )
      );
    setAtMs(reads ? fromMs + (x / plot.width) * (toMs - fromMs) : null);
    setTouch(event.pointerType !== 'mouse');
  };
  const endDrag = (event: PointerEvent) => {
    if (event.pointerType === 'mouse') return;
    dragFrom.current = null;
    setAtMs(null);
  };
  // A moment that rolled out of the range when the data moved on is no longer read.
  const shown = atMs !== null && atMs >= fromMs && atMs <= toMs ? atMs : null;
  const read = (at: number) => {
    const rows = [
      ...(total ? [{ key: 'total', name: t('quota_pool.all'), trace: total }] : []),
      ...pools.map((pool) => ({
        key: poolKey(pool),
        name: poolProviderLabel(t, pool.provider, pool.displayName),
        trace: pool,
        accent: poolProviderStyle(pool.provider).style,
      })),
    ];
    return rows.map((row) => ({
      key: row.key,
      name: row.name,
      accent: 'accent' in row ? row.accent : undefined,
      value: number(traceAt(row.trace, at, nowMs, mode)),
    }));
  };
  const heading = (at: number) =>
    `${moment(at)}${at > nowMs ? ` · ${t('quota_pool.projected')}` : ''}`;
  // Under a finger, or where the line can leave no room on either side, the readout would cover what
  // is being read, so it sits at the bottom of the screen instead.
  const docked = touch || width < 2 * (READOUT_WIDTH + 10);
  const readoutLeft = (at: number) =>
    at + 10 + READOUT_WIDTH <= width ? at + 10 : at - 10 - READOUT_WIDTH;
  const inspected = shown ?? Math.min(Math.max(nowMs, fromMs), toMs);
  const x = shown === null ? 0 : toX(scale, shown);
  const readout = shown !== null && (
    <div
      className={v.readout}
      data-docked={docked || undefined}
      style={docked ? undefined : { left: readoutLeft(x), top: readoutTop, width: READOUT_WIDTH }}
      aria-hidden="true"
    >
      <strong>{heading(shown)}</strong>
      {read(shown).map((row) => (
        <span key={row.key} style={row.accent}>
          <i />
          {row.name}
          <b>{row.value}</b>
        </span>
      ))}
    </div>
  );
  return (
    <TimelineScale.Provider value={scale}>
      <section
        className={`${v.card} ${v.timeline}`}
        aria-label={label}
        onPointerDown={(event) => {
          if (event.pointerType === 'mouse') readAt(event);
          else if (event.target instanceof Element && event.target.closest('svg[role="img"]'))
            dragFrom.current = event.clientX;
        }}
        onPointerMove={(event) => {
          if (event.pointerType === 'mouse') readAt(event);
          else if (dragFrom.current !== null) {
            if (shown !== null || Math.abs(event.clientX - dragFrom.current) >= DRAG_PX)
              readAt(event);
          }
        }}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={(event) => {
          if (event.pointerType === 'mouse') setAtMs(null);
        }}
      >
        {children}
        <div className={v.cursorLayer}>
          <div ref={plotRef} className={v.cursorPlot}>
            <input
              type="range"
              className={v.cursorInput}
              aria-label={t('quota_pool.timeline_inspect')}
              min={fromMs}
              max={toMs}
              step={Math.max(HOUR_MS / 4, (toMs - fromMs) / 168)}
              value={inspected}
              aria-valuetext={[
                heading(inspected),
                ...read(inspected).map((row) => `${row.name} ${row.value}`),
              ].join(', ')}
              onChange={(event) => {
                setReadoutTop(READOUT_TOP);
                setTouch(false);
                setAtMs(Number(event.target.value));
              }}
              onBlur={() => setAtMs(null)}
            />
            {shown !== null && (
              <>
                <i className={v.cursor} style={{ left: x }} aria-hidden="true" />
                {docked ? createPortal(readout, document.body) : readout}
              </>
            )}
          </div>
        </div>
      </section>
    </TimelineScale.Provider>
  );
}

/** One trace on the shared axis. The scale is the trace's own; the figure beside it gives the size. */
export function LaneChart({
  trace,
  title,
  height,
  axis = false,
  savedData = false,
  historyOnly = false,
}: {
  trace: PoolTrace;
  title: string;
  height: number;
  /** Draws the date labels; one lane carries them for all. */
  axis?: boolean;
  savedData?: boolean;
  /** A retired source: its projection is no forecast. */
  historyOnly?: boolean;
}) {
  const { t, number, date, locale } = useQuotaFormat();
  const id = useId();
  const scale = useContext(TimelineScale);
  const { width, fromMs, toMs, nowMs, mode } = scale;
  const projected = historyOnly ? [] : trace.projected;
  const samples = inRange(chartSamples(trace.recorded, projected, mode), fromMs, toMs);
  const frame = {
    width,
    height,
    left: 0,
    right: width,
    top: 26,
    bottom: height - (axis ? 28 : 10),
  };
  const { x, y, min, segmentRuns } = chartGeometry(
    samples,
    mode,
    trace.capacityPoints,
    fromMs,
    toMs,
    frame
  );
  const nowInside = nowMs >= fromMs && nowMs <= toMs;
  const resets =
    mode === 'remaining' && !historyOnly
      ? trace.resets
          .filter((reset) => reset.gainPoints > 0 && reset.atMs >= fromMs && reset.atMs <= toMs)
          .map((reset) => {
            const text = `+${number(reset.gainPoints)}`;
            return { ...reset, text, px: x(reset.atMs), width: text.length * 7.5 };
          })
      : [];
  const nowText = t(savedData ? 'quota_pool.saved_snapshot' : 'quota_pool.now');
  // "Now" keeps its place on the axis lane; a reset label that would touch it is left out.
  const nowLabel = axis && nowInside ? [{ px: x(nowMs), width: nowText.length * 7.5 }] : [];
  const labelled = new Set<object>(fitTickLabels([...nowLabel, ...resets], 0, width));
  return (
    <svg
      className={v.lanePlot}
      viewBox={`0 0 ${width} ${height}`}
      style={{ height }}
      role="img"
      aria-label={title}
    >
      <defs>
        <linearGradient id={`${id}-fill`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--pool-accent)" stopOpacity=".2" />
          <stop offset="100%" stopColor="var(--pool-accent)" stopOpacity="0" />
        </linearGradient>
        <clipPath id={`${id}-clip`}>
          <rect x="0" y="0" width={width} height={height} />
        </clipPath>
      </defs>
      <ChartXAxis
        fromMs={fromMs}
        toMs={toMs}
        x={x}
        frame={frame}
        labelY={axis ? height - 8 : undefined}
        hourly={toMs - fromMs <= 2.5 * 24 * HOUR_MS}
        tickCount={width < 480 ? 4 : width < 850 ? 5 : 8}
        locale={locale}
      />
      <line
        className={min < 0 ? styles.nowLine : v.baseline}
        x1="0"
        x2={width}
        y1={y(0)}
        y2={y(0)}
      />
      <g clipPath={`url(#${id}-clip)`}>
        <PoolTracePaths
          samples={samples}
          mode={mode}
          x={x}
          y={y}
          segmentRuns={segmentRuns}
          stroke="var(--pool-accent)"
          strokeWidth={2.2}
          fillId={`${id}-fill`}
          sparseProjection={samples.filter((sample) => sample.projected).length < 3}
          keyPrefix="lane"
        />
      </g>
      {nowInside && (
        <line
          className={styles.nowLine}
          x1={x(nowMs)}
          x2={x(nowMs)}
          y1={frame.top}
          y2={frame.bottom}
        />
      )}
      {nowLabel.map((label) => (
        <text
          key="now"
          className={styles.nowLabel}
          x={label.px}
          y={14}
          textAnchor={tickAnchor(label.px, 0, width)}
        >
          {nowText}
        </text>
      ))}
      {resets.map((reset) => (
        <g key={reset.atMs} className={v.resetMark}>
          <line x1={reset.px} x2={reset.px} y1={frame.top - 6} y2={frame.top + 6} />
          {labelled.has(reset) && (
            <text x={reset.px} y={14} textAnchor={tickAnchor(reset.px, 0, width)}>
              {reset.text}
            </text>
          )}
          <title>{`${t('quota_pool.reset')}: ${date(reset.atMs)} · ${reset.text} ${t('quota_pool.points')}`}</title>
        </g>
      ))}
      {samples.length === 0 && (
        <text className={styles.emptyChart} x={width / 2} y={height / 2} textAnchor="middle">
          {t('quota_pool.no_history')}
        </text>
      )}
    </svg>
  );
}

/** What the marks in an account's row mean, drawn as they appear there. */
export function TimelineKey() {
  const { t } = useQuotaFormat();
  return (
    <p className={v.key}>
      <span>{t('quota_pool.timeline_key')}</span>
      {(['left', 'empty', 'reset'] as const).map((mark) => (
        <span key={mark}>
          <i data-mark={mark} aria-hidden="true" />
          {t(`quota_pool.timeline_key_${mark}`)}
        </span>
      ))}
    </p>
  );
}

/** One account's quota ahead: a line falling to empty, dots while it is, and its return at the reset. */
export function AccountSlopeLine({ account }: { account: PoolAccount }) {
  const { t, moment, day } = useQuotaFormat();
  const scale = useContext(TimelineScale);
  const { width, fromMs, toMs, nowMs, mode } = scale;
  const { emptyAtMs, resetAtMs, remainingPercent } = account;
  const facts = [
    account.status === 'ok' &&
      (emptyAtMs === null
        ? t('quota_pool.not_before_reset')
        : emptyAtMs <= nowMs
          ? t('quota_pool.empty_now')
          : `${t('quota_pool.runs_out')} ${moment(emptyAtMs)}`),
    resetAtMs !== null && t('quota_pool.limit_resets', { date: moment(resetAtMs) }),
  ]
    .filter((fact) => fact !== false)
    .join(' · ');
  // Rate views end just after now, and an earlier range before it: neither has room ahead.
  if (
    account.status !== 'ok' ||
    remainingPercent === null ||
    mode !== 'remaining' ||
    nowMs < fromMs ||
    nowMs >= toMs
  )
    return <span className={v.slopeText}>{account.disabled ? null : facts}</span>;
  const slope = accountSlope({
    percent: remainingPercent,
    endPercent:
      account.resetFromPoints == null || account.plan.capacityPoints <= 0
        ? null
        : (account.resetFromPoints / account.plan.capacityPoints) * 100,
    emptyAtMs,
    resetAtMs,
    nowMs,
    toMs,
    x: (atMs) => toX(scale, atMs),
  });
  const { now, end, dry, reset } = slope;
  const words = (key: 'out' | 'back' | 'lasts', atMs: number) =>
    [moment(atMs), day(atMs)].map((date) => t(`quota_pool.timeline_${key}`, { date }));
  const labels = slopeLabels(
    slope,
    {
      out:
        emptyAtMs === null
          ? null
          : emptyAtMs <= nowMs
            ? [t('quota_pool.empty_now')]
            : words('out', emptyAtMs),
      back: resetAtMs === null ? null : words('back', resetAtMs),
      lasts: resetAtMs === null ? null : words('lasts', resetAtMs),
    },
    width
  );
  return (
    <span className={v.slope}>
      <span className={styles.srOnly}>{facts}</span>
      <i className={v.slopeNow} style={{ left: now.x }} aria-hidden="true" />
      <svg viewBox={`0 0 ${width} ${SLOPE_HEIGHT}`} height={SLOPE_HEIGHT} aria-hidden="true">
        {end.x > now.x && (
          <>
            <path
              className={v.slopeFill}
              d={`M${now.x} ${SLOPE_BOTTOM}V${now.y}L${end.x} ${end.y}V${SLOPE_BOTTOM}Z`}
            />
            <path className={v.slopeLine} d={`M${now.x} ${now.y}L${end.x} ${end.y}`} />
          </>
        )}
        {dry && <path className={v.slopeDry} d={`M${dry.from} ${SLOPE_BOTTOM}H${dry.to}`} />}
        {reset !== null && (
          <>
            <path
              className={v.slopeRise}
              d={`M${reset} ${dry ? SLOPE_BOTTOM : end.y}V${SLOPE_TOP}`}
            />
            <circle className={v.slopeDot} cx={reset} cy={SLOPE_TOP} r="3" />
          </>
        )}
        {labels.map((label) => (
          <text key={label.text} x={label.x} y={label.y} textAnchor={label.anchor}>
            {label.text}
          </text>
        ))}
      </svg>
    </span>
  );
}
