import type { ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  AnalyticsMetrics,
  AnalyticsProviderBucket,
  AnalyticsResponse,
} from '@/domain/analytics/types';
import { providerInk } from '@/features/providers/identity';
import {
  IconAlertTriangle,
  IconBot,
  IconCheck,
  IconCopy,
  IconDollarSign,
  IconDownload,
  IconFilterAll,
  IconInfo,
  IconInbox,
  IconModelCluster,
  IconPencil,
  IconSatellite,
  IconTimer,
  IconUpload,
} from '@/components/ui/icons';
import { withinRangeLimit } from '@/domain/analytics/rangeLimits';
import { AnalyticsChart } from './AnalyticsChart';
import { HourHeatmap } from './HourHeatmap';
import { accountName } from './accountName';
import { rangeZoneLabel } from './displayZone';
import { ProviderStackChart } from './ProviderStackChart';
import { bucketTimeline, lineSegments, smoothPath } from './chartGeometry';
import { analyticsCompact, analyticsMoney, analyticsNumber, analyticsTimeWithZone } from './format';
import type { AnalyticsTab } from './queryState';
import { TrendChart, type TrendSeries } from './TrendChart';
import { trendLines, type TrendLines } from './uiState';
import styles from './AnalyticsPage.module.scss';

type Metric =
  | 'calls'
  | 'failure_calls'
  | 'total_tokens'
  | 'input_tokens'
  | 'output_tokens'
  | 'cache_read_tokens'
  | 'cache_creation_tokens'
  | 'reasoning_tokens'
  | 'uncached_input_tokens'
  | 'average_latency_ms'
  | 'p95_latency_ms'
  | 'p95_ttft_ms'
  | 'cost'
  | 'priced_calls'
  | 'unpriced_calls';
type View = Exclude<AnalyticsTab, 'rates' | 'requests' | 'routing'>;

/** One colour per charted metric on every tab, never a provider, status or warning colour. */
const METRIC_COLOR: Partial<Record<Metric, string>> = {
  calls: 'var(--analytics-requests)',
  total_tokens: 'var(--analytics-tokens)',
  input_tokens: 'var(--analytics-input)',
  output_tokens: 'var(--analytics-output)',
  cache_read_tokens: 'var(--analytics-cache-read)',
  cost: 'var(--analytics-cost)',
  cache_creation_tokens: 'var(--analytics-cache-write)',
  reasoning_tokens: 'var(--analytics-reasoning)',
  uncached_input_tokens: 'var(--analytics-uncached)',
  priced_calls: 'var(--analytics-priced)',
  unpriced_calls: 'var(--analytics-unpriced)',
  p95_latency_ms: 'var(--analytics-p95)',
  average_latency_ms: 'var(--analytics-average)',
  p95_ttft_ms: 'var(--analytics-ttft)',
};
const ICONS: Record<Metric, ComponentType<{ size?: number }>> = {
  calls: IconInbox,
  failure_calls: IconAlertTriangle,
  total_tokens: IconModelCluster,
  input_tokens: IconDownload,
  output_tokens: IconUpload,
  cache_read_tokens: IconCopy,
  cache_creation_tokens: IconPencil,
  reasoning_tokens: IconBot,
  uncached_input_tokens: IconFilterAll,
  average_latency_ms: IconTimer,
  p95_latency_ms: IconTimer,
  p95_ttft_ms: IconSatellite,
  cost: IconDollarSign,
  priced_calls: IconCheck,
  unpriced_calls: IconInfo,
};
const cards: Record<View, Metric[]> = {
  overview: [
    'calls',
    'failure_calls',
    'cost',
    'p95_latency_ms',
    'total_tokens',
    'input_tokens',
    'output_tokens',
    'cache_read_tokens',
  ],
  tokens: [
    'input_tokens',
    'uncached_input_tokens',
    'output_tokens',
    'cache_read_tokens',
    'cache_creation_tokens',
    'reasoning_tokens',
  ],
  cost: ['cost', 'priced_calls', 'unpriced_calls'],
  performance: ['p95_latency_ms', 'average_latency_ms', 'p95_ttft_ms'],
};
/** Durations share one millisecond scale, so they share a plot; the dash backs up the colour. */
const trends: Record<View, { metric: Metric; dash?: TrendSeries['dash'] }[]> = {
  overview: [{ metric: 'calls' }, { metric: 'total_tokens' }, { metric: 'cost' }],
  tokens: [
    { metric: 'total_tokens' },
    { metric: 'output_tokens' },
    { metric: 'cache_read_tokens' },
  ],
  cost: [{ metric: 'cost' }],
  // TTFT has its own chart: mixed methods, and far smaller than execution durations.
  performance: [{ metric: 'p95_latency_ms' }, { metric: 'average_latency_ms', dash: 'dashed' }],
};
const breakdowns: Record<View, Metric> = {
  overview: 'calls',
  tokens: 'output_tokens',
  cost: 'cost',
  performance: 'p95_latency_ms',
};
const valueOf = (metrics: AnalyticsMetrics, metric: Metric): number | null =>
  metric === 'cost'
    ? metrics.cost.usd
    : metric === 'priced_calls' || metric === 'unpriced_calls'
      ? (metrics.cost[metric] ?? null)
      : metrics[metric];
/** What prox-usage splits by provider; it has no per-provider durations over time. */
const providerValue = (part: AnalyticsProviderBucket, metric: Metric): number | null =>
  metric === 'cost'
    ? (part.cost_usd ?? null)
    : metric === 'calls' || metric.endsWith('_tokens')
      ? ((part[metric as keyof AnalyticsProviderBucket] as number | undefined) ?? null)
      : null;
const DASHES: TrendSeries['dash'][] = [undefined, 'dashed', 'dotted'];
const isDuration = (metric: Metric) => metric.endsWith('_ms');
/** Sums: an hour with no retained events really is zero. Durations have no reading then. */
const additive = (metric: Metric) => !isDuration(metric);

export function AnalyticsViews({
  tab,
  data,
  onBucket,
  onModel,
  onProvider,
  failures,
  onShowHourly,
  lines = 'metric',
  onLines,
  zone = 'UTC',
  reveal = false,
}: {
  tab: View;
  data: AnalyticsResponse;
  onBucket: (bucket: number) => void;
  onModel: (model: string) => void;
  onProvider: (provider: string) => void;
  /** Overview draws failed events in its breakdowns; absent when an outcome filter is set. */
  failures?: { onModel: (model: string) => void; onProvider: (provider: string) => void };
  /** Switches the page to hourly buckets, which the hour map needs. */
  onShowHourly: () => void;
  /** What the trend graph's lines are, where the answer can split them. */
  lines?: TrendLines;
  onLines?: (lines: TrendLines) => void;
  /** The page's time zone: day buckets, ticks and labels follow it. */
  zone?: string;
  /** The browser's "Show emails" choice, for account names. */
  reveal?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const interval = data.granularity === 'day' ? 86_400_000 : 3_600_000;
  // CPA returns only buckets with events. When the range is fully retained, an absent bucket
  // is a quiet hour: sums draw it as zero instead of breaking the line. Durations still break.
  const byBucket = new Map(data.timeline.map((point) => [point.bucket_ms, point]));
  const buckets = data.coverage.raw_complete
    ? bucketTimeline([...byBucket.keys()], data.from_ms, data.to_ms, interval, zone)
    : data.timeline.map((point) => ({ at: point.bucket_ms, present: true }));
  const hourly = (metric: Metric) =>
    buckets
      .filter((bucket) => bucket.present || additive(metric))
      .map((bucket) => {
        const point = byBucket.get(bucket.at);
        return { at: bucket.at, value: point ? valueOf(point, metric) : 0 };
      });
  const trend = trends[tab];
  // Metrics whose hourly values this tab draws in a trend chart.
  const plotted = new Set<Metric>([
    ...trend.map((s) => s.metric),
    ...(tab === 'performance' ? (['p95_ttft_ms'] as const) : []),
  ]);
  const providerLabel = (provider: string) =>
    data.providers.find((p) => p.key === provider)?.label ?? provider;
  const split = tab === 'performance' ? [] : (data.provider_timeline ?? []);
  // Busiest first, as the token bars list them, so it takes the solid line.
  const callsOf = (provider: string) => data.providers.find((p) => p.key === provider)?.calls ?? 0;
  const splitProviders = [...new Set(split.map((part) => part.provider))].sort(
    (a, b) => callsOf(b) - callsOf(a) || (a < b ? -1 : 1)
  );
  const byProvider = lines === 'provider' && splitProviders.length > 0;
  const inks = splitProviders.map((p) => providerInk(p) ?? 'var(--text-tertiary)');
  // Two providers in two colours need no dash; more, or a shared colour, do.
  const dashed = inks.length > 2 || new Set(inks).size < inks.length;
  const dashes: TrendSeries['dash'][] = [];
  inks.forEach((ink, index) => {
    // By rank, moved on while a busier provider in the same ink already has that dash.
    const from = DASHES.map((_, step) => DASHES[(index + step) % DASHES.length]);
    const taken = dashes.filter((_, other) => inks[other] === ink);
    dashes.push(
      dashed
        ? from[
            Math.max(
              0,
              from.findIndex((dash) => !taken.includes(dash))
            )
          ]
        : undefined
    );
  });
  // An older server splits everything but cost, which is then unknown, not zero.
  const splits = (metric: Metric) =>
    metric !== 'cost' || split.some((part) => part.cost_usd !== undefined);
  const parts = new Map(split.map((part) => [`${part.bucket_ms}:${part.provider}`, part]));
  const providerLines = trend.flatMap(({ metric }) =>
    splitProviders.map((provider, index) => ({ metric, provider, index }))
  );
  const breakdownMetric = breakdowns[tab];
  // With every outcome shown, Overview's event bars carry their failed part.
  const failureSplit = tab === 'overview' ? failures : undefined;
  const breakdownTitle = failureSplit
    ? t('analytics.events_and_failures')
    : t(`analytics.metrics.${breakdownMetric}`);
  const breakdownFormat =
    breakdownMetric === 'cost' ? 'money' : isDuration(breakdownMetric) ? 'exact' : 'compact';
  const hasSamples = data.timeline.length + data.providers.length + data.models.length > 0;
  const label = (metric: Metric) =>
    metric === 'priced_calls' || metric === 'unpriced_calls'
      ? t(`analytics.${metric === 'priced_calls' ? 'priced_events' : 'unpriced_events'}`)
      : t(`analytics.metrics.${metric}`);
  const display = (metric: Metric, value: number | null) =>
    metric === 'cost'
      ? analyticsMoney(value, i18n.language)
      : isDuration(metric)
        ? analyticsNumber(value, i18n.language)
        : analyticsCompact(value, i18n.language);
  // Sublines add a related server value that has no card of its own on this tab.
  const subline = (metric: Metric): string | null => {
    const s = data.summary;
    // An unavailable cost already says so in the value; don't repeat it.
    if (metric === 'cost')
      return s.cost.usd === null ? null : t(`analytics.price_status.${s.cost.status}`);
    if (tab !== 'overview') return null;
    const n = (value: number | null) => analyticsCompact(value, i18n.language);
    switch (metric) {
      case 'calls':
        return t('analytics.card.succeeded', { value: n(s.success_calls) });
      case 'failure_calls':
        return t('analytics.card.of_events', { value: n(s.calls) });
      case 'p95_latency_ms':
        return s.p95_ttft_ms === null
          ? null
          : t('analytics.card.ttft', {
              value: `${analyticsNumber(s.p95_ttft_ms, i18n.language)} ms`,
            });
      case 'total_tokens':
        return t('analytics.card.reasoning', { value: n(s.reasoning_tokens) });
      case 'input_tokens':
        return s.uncached_input_tokens === null
          ? null
          : t('analytics.card.uncached', { value: n(s.uncached_input_tokens) });
      case 'cache_read_tokens':
        return t('analytics.card.writes', { value: n(s.cache_creation_tokens) });
      default:
        return null;
    }
  };
  return (
    <>
      <div className={styles.metrics} data-count={cards[tab].length} data-tab={tab}>
        {cards[tab].map((metric) => {
          const Icon = ICONS[metric];
          const value = valueOf(data.summary, metric);
          // A metric keeps its ink on every tab; failures turn red only when there are some.
          const color =
            metric === 'failure_calls'
              ? value
                ? 'var(--error-color)'
                : undefined
              : METRIC_COLOR[metric];
          const sparkPoints = hourly(metric);
          const spark = lineSegments(sparkPoints, {
            from: data.from_ms,
            to: data.to_ms,
            interval,
            left: 0,
            right: 100,
            top: 2,
            bottom: 26,
          });
          // A sparkline only adds context to a known total that actually varies.
          const sparkValues = data.timeline
            .map((p) => valueOf(p, metric))
            .filter((v): v is number => v !== null);
          // Varies across the drawn hours, including quiet hours drawn as zero.
          const sparkShown =
            value !== null &&
            new Set(sparkPoints.map((p) => p.value).filter((v) => v !== null)).size > 1;
          // A missing total says why; it points below only when this tab charts the hourly values.
          const sub =
            value === null
              ? t(
                  sparkValues.length > 0 && plotted.has(metric)
                    ? 'analytics.card.hourly_only'
                    : 'analytics.card.no_range_total'
                )
              : subline(metric);
          return (
            <article
              key={metric}
              className={styles.metric}
              style={color ? { ['--metric-color' as string]: color } : undefined}
              data-tone={color ? 'metric' : 'neutral'}
              data-spark={sparkShown}
            >
              <span className={styles.metricLabel}>
                <span className={styles.metricIcon} aria-hidden="true">
                  <Icon size={14} />
                </span>
                {label(metric)}
              </span>
              <div className={styles.metricValue}>
                <strong
                  title={analyticsNumber(value, i18n.language, metric === 'cost')}
                  className={metric === 'failure_calls' && value ? styles.failure : undefined}
                  data-unavailable={value === null}
                >
                  {display(metric, value)}
                </strong>
                {sparkShown ? (
                  <svg
                    viewBox="0 0 100 28"
                    preserveAspectRatio="none"
                    className={styles.spark}
                    data-charted={color !== undefined}
                    aria-hidden="true"
                  >
                    {/* Runs of one or two hours read as specks at card size; the trend chart marks them. */}
                    {spark.segments
                      .filter((segment) => segment.length > 2)
                      .map((segment, index) => (
                        <path
                          key={index}
                          d={smoothPath(segment)}
                          vectorEffect="non-scaling-stroke"
                        />
                      ))}
                  </svg>
                ) : // The page-level empty state already says nothing was retained.
                value !== null && data.summary.calls > 0 && sparkValues.length > 0 ? (
                  // The same value every hour: a level line keeps the card's shape.
                  <>
                    <svg
                      viewBox="0 0 100 28"
                      preserveAspectRatio="none"
                      className={styles.spark}
                      data-charted={color !== undefined}
                      aria-hidden="true"
                    >
                      <path d="M0,14 L100,14" vectorEffect="non-scaling-stroke" />
                    </svg>
                    <span className={styles.srOnly}>{t('analytics.no_hourly_change')}</span>
                  </>
                ) : (
                  value !== null &&
                  data.summary.calls > 0 && (
                    <span className={styles.noSpark}>{t('analytics.no_hourly_series')}</span>
                  )
                )}
              </div>
              {sub && <small>{sub}</small>}
            </article>
          );
        })}
      </div>
      {(tab === 'tokens' || tab === 'performance') && (
        <div className={`${styles.notice} ${styles.methodNote}`}>
          <span>{t(`analytics.${tab === 'tokens' ? 'tokens_summary' : 'timing_summary'}`)}</span>
          <details>
            <summary>{t('analytics.measurement_details')}</summary>
            <p>{t(`analytics.${tab === 'tokens' ? 'tokens_note' : 'timing_note'}`)}</p>
          </details>
        </div>
      )}
      {tab === 'cost' && (
        <div className={styles.notice}>
          <p>{t('analytics.price_note')}</p>
          {data.summary.cost.reasons.length > 0 && <p>{data.summary.cost.reasons.join(' · ')}</p>}
        </div>
      )}
      {/* With nothing retained the page notice explains it; empty charts would only repeat it. */}
      {hasSamples && (
        <>
          <div className={styles.trendCharts} data-view={tab}>
            <TrendChart
              title={t(`analytics.trend.${tab}`)}
              series={
                byProvider
                  ? providerLines.map(({ metric, provider, index }) => ({
                      key: `${metric}:${provider}`,
                      label: `${providerLabel(provider)} ${t(`analytics.metrics.${metric}`)}`,
                      lane: {
                        key: metric,
                        label: t(`analytics.metrics.${metric}`),
                        name: providerLabel(provider),
                      },
                      color: inks[index],
                      dash: dashes[index],
                      currency: metric === 'cost',
                    }))
                  : trend.map(({ metric, dash }) => ({
                      key: metric,
                      label: t(`analytics.metrics.${metric}`),
                      color: METRIC_COLOR[metric] ?? 'var(--primary-color)',
                      dash,
                      currency: metric === 'cost',
                    }))
              }
              controls={
                splitProviders.length > 0 && (
                  <div
                    role="group"
                    aria-label={t('analytics.trend_lines.label')}
                    className={styles.segmented}
                  >
                    {trendLines.map((value) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={lines === value}
                        onClick={() => onLines?.(value)}
                      >
                        {t(`analytics.trend_lines.${value}`)}
                      </button>
                    ))}
                  </div>
                )
              }
              points={buckets
                .filter((bucket) => bucket.present || trend.some(({ metric }) => additive(metric)))
                .map((bucket) => {
                  const point = byBucket.get(bucket.at);
                  if (byProvider)
                    return {
                      at: bucket.at,
                      values: providerLines.map(({ metric, provider }) => {
                        const part = parts.get(`${bucket.at}:${provider}`);
                        // Quiet only when the range is fully retained, as for a whole bucket.
                        return part
                          ? providerValue(part, metric)
                          : data.coverage.raw_complete && splits(metric)
                            ? 0
                            : null;
                      }),
                    };
                  return {
                    at: bucket.at,
                    values: trend.map(({ metric }) =>
                      point ? valueOf(point, metric) : additive(metric) ? 0 : null
                    ),
                  };
                })}
              from={data.from_ms}
              to={data.to_ms}
              interval={interval}
              sharedScale={tab === 'performance'}
              zone={zone}
              area={tab !== 'performance' && !byProvider}
              onSelect={onBucket}
            />
            {tab === 'performance' && (
              <TrendChart
                title={t('analytics.metrics.p95_ttft_ms')}
                series={[
                  {
                    key: 'p95_ttft_ms',
                    label: t('analytics.metrics.p95_ttft_ms'),
                    color: 'var(--analytics-ttft)',
                  },
                ]}
                points={data.timeline.map((point) => ({
                  at: point.bucket_ms,
                  values: [point.p95_ttft_ms],
                }))}
                from={data.from_ms}
                to={data.to_ms}
                interval={interval}
                area={false}
                onSelect={onBucket}
                zone={zone}
              />
            )}
          </div>
          {tab === 'tokens' && data.provider_timeline && data.provider_timeline.length > 0 && (
            <ProviderStackChart
              title={t('analytics.provider_split.title')}
              split={data.provider_timeline}
              // Every bucket keeps its slot; with partial coverage an absent one is unmeasured.
              buckets={bucketTimeline(
                data.timeline.map((point) => point.bucket_ms),
                data.from_ms,
                data.to_ms,
                interval,
                zone
              ).map((bucket) => ({
                at: bucket.at,
                measured: bucket.present || data.coverage.raw_complete,
              }))}
              interval={interval}
              from={data.from_ms}
              zone={zone}
              label={providerLabel}
            />
          )}
          <div className={styles.chartGrid}>
            <AnalyticsChart
              title={`${t('analytics.by_provider')} · ${breakdownTitle}`}
              format={breakdownFormat}
              data={data.providers.map((p) => ({
                key: p.key,
                label: p.label,
                value: valueOf(p, breakdownMetric),
                failed: p.failure_calls,
                provider: p.key,
              }))}
              onSelect={onProvider}
              failures={failureSplit && { onSelect: failureSplit.onProvider }}
            />
            <AnalyticsChart
              title={`${t('analytics.by_model')} · ${breakdownTitle}`}
              format={breakdownFormat}
              data={data.models.map((m) => ({
                key: m.key,
                label: m.label,
                value: valueOf(m, breakdownMetric),
                failed: m.failure_calls,
                // A model takes a provider's colour only when one provider served all of it.
                provider: m.providers?.length === 1 ? m.providers[0] : undefined,
              }))}
              onSelect={onModel}
              failures={failureSplit && { onSelect: failureSplit.onModel }}
            />
          </div>
          {/* Read-only: ProxUI has no concurrency limit to set; the peaks show where limits bite. */}
          {tab === 'performance' && data.accounts && data.accounts.length > 0 && (
            <div className={styles.peakChart}>
              <AnalyticsChart
                title={t('analytics.peak_in_flight')}
                note={t('analytics.peak_in_flight_note')}
                detailLabel={t('analytics.peak_at')}
                format="exact"
                data={data.accounts.map((account) => ({
                  key: JSON.stringify([account.instance, account.auth_index]),
                  label: account.instance
                    ? `${accountName(account, reveal, t)} · ${account.instance}`
                    : accountName(account, reveal, t),
                  value: account.peak_in_flight,
                  detail:
                    typeof account.peak_at_ms === 'number' && Number.isFinite(account.peak_at_ms)
                      ? analyticsTimeWithZone(account.peak_at_ms, i18n.language, zone)
                      : undefined,
                  provider: account.providers.length === 1 ? account.providers[0] : undefined,
                }))}
              />
            </div>
          )}
          {/* One hour has nothing to compare; Today at noon already has twelve. A range too long
              for hourly buckets has no hours to map. */}
          {tab === 'overview' &&
            data.to_ms - data.from_ms > 3_600_000 &&
            withinRangeLimit(data.from_ms, data.to_ms, 'hour') && (
              <HourHeatmap
                title={t('analytics.heatmap.title', {
                  zone: rangeZoneLabel(zone, data.from_ms, data.to_ms, i18n.language),
                })}
                zone={zone}
                weekly={data.weekly}
                // The page's hourly series: quiet hours are zeros only with complete coverage.
                points={new Map(hourly('calls').map((point) => [point.at, point.value]))}
                from={data.from_ms}
                to={data.to_ms}
                hourly={data.granularity === 'hour'}
                onSelect={onBucket}
                onShowHourly={onShowHourly}
              />
            )}
        </>
      )}
    </>
  );
}
