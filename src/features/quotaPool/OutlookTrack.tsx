import type { ReactNode } from 'react';
import type { PoolAccount, PoolTrace, QuotaPool } from '@/domain/quotaPool/types';
import { HOUR_MS } from '@/utils/time/durations';
import { midnights } from './chartGeometry';
import { ChartXAxis } from './ChartXAxis';
import { outlook } from './model/outlook';
import { filledSpans, placeLabels, type TrackRange } from './model/outlookTrack';
import type { BriefEvent } from './model/quotaBrief';
import { ResetPoints } from './ResetPoints';
import { useElementWidth } from './useElementWidth';
import { useQuotaFormat } from './useQuotaFormat';
import v from './QuotaViews.module.scss';

/** Average advance of a label's words and of its bolder date, to tell which labels clear each other. */
const CHAR_PX = 6.7;
const DATE_PX = 7.7;

interface TrackEvent {
  key: string;
  kind: BriefEvent['kind'] | 'no-resets';
  atMs: number;
  what: string;
  detail?: ReactNode;
  /** The detail as plain text, to size it. */
  detailText?: string;
}

/** A forecast drawn to scale: a bar while there is quota, a dashed line while there is none. */
export function OutlookTrack({
  trace,
  pool,
  events,
  rateEmptyAtMs = null,
  range,
  nowMs,
  axis = false,
  total = false,
  nameOf,
}: {
  trace: Pick<PoolTrace, 'poolEmptyAtMs' | 'resets' | 'projected'> | null;
  /** The pool whose own events are drawn; the total draws its resets and run-outs only. */
  pool?: QuotaPool;
  events: readonly BriefEvent[];
  /** When it would run out if nothing reset, marked where that differs. */
  rateEmptyAtMs?: number | null;
  range: TrackRange;
  nowMs: number;
  /** Carries the dates for the tracks below it. */
  axis?: boolean;
  /** Everything added up: a phone's list leaves these to the providers below. */
  total?: boolean;
  nameOf: (account: PoolAccount) => string;
}) {
  const { t, locale, number, moment, duration, limitName } = useQuotaFormat();
  const [ref, width] = useElementWidth<HTMLDivElement>(860);
  const { fromMs, toMs } = range;
  const x = (atMs: number) => ((atMs - fromMs) / (toMs - fromMs)) * width;
  const ahead = trace && trace.projected.length > 0 ? outlook(trace, nowMs) : null;

  const shown: TrackEvent[] = [];
  const runsOut = (atMs: number, backAtMs: number | null) => {
    const gap =
      backAtMs === null
        ? undefined
        : t('quota_pool.event_gap', { duration: duration(backAtMs - atMs) });
    shown.push({
      key: `out-${atMs}`,
      kind: 'runs-out',
      atMs,
      what: t('quota_pool.event_runs_out'),
      detail: gap,
      detailText: gap,
    });
  };
  if (ahead) {
    for (const gap of ahead.gaps) if (gap.emptyAtMs > nowMs) runsOut(gap.emptyAtMs, gap.backAtMs);
    for (const reset of ahead.resets)
      shown.push({
        key: `reset-${reset.atMs}`,
        kind: 'resets',
        atMs: reset.atMs,
        what: t('quota_pool.event_resets'),
        detail: (
          <ResetPoints
            bare
            before={reset.beforePoints}
            after={reset.afterPoints}
            gain={reset.gainPoints}
          />
        ),
        detailText: `${number(Math.round(reset.beforePoints ?? 0))} → ${number(Math.round(reset.afterPoints ?? 0))}`,
      });
    if (
      rateEmptyAtMs !== null &&
      rateEmptyAtMs > nowMs &&
      (ahead.emptyAtMs === null || ahead.emptyAtMs - rateEmptyAtMs >= 60_000)
    )
      shown.push({
        key: 'no-resets',
        kind: 'no-resets',
        atMs: rateEmptyAtMs,
        what: t('quota_pool.runs_out_no_resets'),
      });
  }
  for (const event of events) {
    if (event.pool !== pool) continue;
    if (event.kind === 'limit-back')
      shown.push({
        key: `back-${event.account.id}-${event.limit.id}`,
        kind: event.kind,
        atMs: event.atMs,
        what: t('quota_pool.event_limit_back', { limit: limitName(event.limit) }),
        detail: nameOf(event.account),
        detailText: nameOf(event.account),
      });
    else if (event.kind === 'resets-expire') {
      const unused = t('quota_pool.event_unused', { n: event.count });
      shown.push({
        key: `expire-${event.atMs}`,
        kind: event.kind,
        atMs: event.atMs,
        what: t('quota_pool.event_resets_expire'),
        detail: unused,
        detailText: unused,
      });
    }
  }
  const inside = shown.filter(({ atMs }) => atMs > fromMs && atMs <= toMs);
  const below = (event: TrackEvent) => event.kind === 'runs-out' || event.kind === 'no-resets';
  const minor = (event: TrackEvent) => event.kind !== 'resets' && event.kind !== 'runs-out';
  const placed = new Map(
    [true, false].flatMap((side) => {
      const line = inside.filter((event) => below(event) === side).sort((a, b) => a.atMs - b.atMs);
      const places = placeLabels(
        line.map((event) => {
          const date = moment(event.atMs).length * DATE_PX;
          const words = (event.what.length + 1) * CHAR_PX + date;
          return {
            px: x(event.atMs),
            minor: minor(event),
            widths: [
              ...(event.detailText ? [words + (event.detailText.length + 1) * CHAR_PX] : []),
              words,
              // The bar's end or the reset mark still says which it is.
              ...(minor(event) ? [] : [date]),
            ],
          };
        }),
        width
      );
      return line.map((event, index) => {
        const place = places[index];
        const sizes = ['full', 'words', 'date'].slice(event.detailText ? 0 : 1);
        return [event.key, place && { size: sizes[place.size], end: place.end }] as const;
      });
    })
  );
  const percent = (atMs: number) => `${((atMs - fromMs) / (toMs - fromMs)) * 100}%`;
  const spans = ahead ? filledSpans(ahead.gaps, range) : [];
  const firstDay = midnights(fromMs, toMs)[0];
  return (
    <div className={v.track} data-axis={axis || undefined} data-total={total || undefined}>
      <div ref={ref} className={v.trackPlot}>
        <svg className={v.trackGrid} aria-hidden="true">
          <ChartXAxis
            fromMs={fromMs}
            toMs={toMs}
            x={x}
            frame={{ left: 0, right: width, top: axis ? 22 : 0, bottom: 400 }}
            labelY={axis ? 15 : undefined}
            hourly={toMs - fromMs <= 48 * HOUR_MS}
            tickCount={width < 600 ? 4 : 8}
            locale={locale}
          />
          {axis && (firstDay === undefined || x(firstDay) > 64) && (
            <text className={v.trackNow} x="0" y="15">
              {t('quota_pool.now')}
            </text>
          )}
        </svg>
        {ahead && (
          <div className={v.trackBar} aria-hidden="true">
            {spans.map(([start, end]) => (
              <i
                key={start}
                data-part="filled"
                style={{ left: percent(start), width: `calc(${percent(fromMs + end - start)})` }}
              />
            ))}
            {inside
              .filter((event) => event.kind !== 'runs-out')
              .map((event) => (
                <i
                  key={event.key}
                  data-part={event.kind}
                  style={{ left: percent(event.atMs) }}
                  title={`${event.what} ${moment(event.atMs)}${event.detailText ? ` · ${event.detailText}` : ''}`}
                />
              ))}
          </div>
        )}
      </div>
      {inside.length > 0 && (
        <ol aria-label={t('quota_pool.coming_up')}>
          {inside
            .sort((a, b) => a.atMs - b.atMs)
            .map((event) => {
              const place = placed.get(event.key);
              return (
                <li
                  key={event.key}
                  data-kind={event.kind}
                  data-size={place?.size ?? 'none'}
                  data-below={below(event) || undefined}
                  style={
                    place?.end
                      ? { right: `calc(100% - ${percent(event.atMs)})` }
                      : { left: percent(event.atMs) }
                  }
                >
                  <span>{event.what} </span>
                  <time dateTime={new Date(event.atMs).toISOString()}>{moment(event.atMs)}</time>
                  {event.detail && <small> {event.detail}</small>}
                </li>
              );
            })}
        </ol>
      )}
    </div>
  );
}
