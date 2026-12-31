# Analytics presentation

prox-usage owns token accounting, cost, coverage, rate resolution and performance metrics through
`src/domain/analytics/types.ts`. This feature renders those values; it must not calculate
prices, token relationships, ratios or aggregate metrics from request pages.

A custom range is two calendar days in the page's zone, both included whole, kept in the address
as `range=custom&from=YYYY-MM-DD&to=YYYY-MM-DD`. `src/domain/analytics/rangeLimits.ts` owns the
longest range for the picker and prox-usage alike: 92 days in day buckets, 31 in hour buckets.

The UI owns range selection, cursor navigation, formatting and chart geometry. Timeline
lines use actual bucket timestamps and never connect missing measurements. prox-usage returns only
buckets that hold events, so when coverage is `raw_complete` an absent bucket is a quiet period:
sums (events, tokens, cost) draw it as zero; durations and TTFT still break the line. With
partial coverage every absent bucket stays a gap. Series of different sizes or units each get a
lane with its own scale; only series in one unit share a plot. Each metric has one ink on every
tab (`AnalyticsPage.module.scss`), never a provider or status colour. "By provider" splits each
lane into a line per provider from `provider_timeline`, on that lane's one scale and in the
provider's ink (`src/features/providers/identity.ts`); dashes join in past two providers.
prox-usage has no per-provider durations over time, so Performance has no such choice. With
partial coverage a provider absent from a bucket is a gap. A chart drilldown
retains all query filters and clears only pagination. Rate inventory is a current configured
rate reference, including unused/unpriced registrations; it is not historical spend.

`createAnalyticsApi` captures the authenticated connection. `useAnalytics` aborts on query,
session or refresh changes and hides results whose query/session no longer match. It reuses
the existing auth-transition observer from quotaPool rather than duplicating reconnect rules.
Request details project named operational fields only; never enumerate arbitrary payload keys.

Synthetic tests and browser exercises use no real credentials, collectors or queues.
