import { beforeEach, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { AnalyticsResponse } from '../src/domain/analytics/types';
import { AnalyticsViews } from '../src/features/analytics/AnalyticsViews';
import { rangeQuery } from '../src/features/analytics/queryState';
import i18n from '../src/i18n';
import { analyticsScenario } from './fixtures/analyticsUi';

const answer = () => analyticsScenario('ready', rangeQuery('24h', Date.UTC(2026, 9, 29, 12)));
const render = (
  data: AnalyticsResponse,
  tab: 'overview' | 'tokens' | 'cost' | 'performance' = 'overview',
  lines: 'metric' | 'provider' = 'provider'
) => {
  const markup = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(AnalyticsViews, {
        tab,
        data,
        lines,
        onLines: () => {},
        onBucket: () => {},
        onModel: () => {},
        onProvider: () => {},
        onShowHourly: () => {},
      })
    )
  );
  const start = markup.indexOf(`data-view="${tab}"`);
  return markup.slice(start, markup.indexOf('</section>', start));
};
/** The data table: column names, then each row's cells. */
const table = (chart: string) => ({
  columns: [...chart.matchAll(/<th scope="col">([^<]*)<\/th>/g)].map((m) => m[1]).slice(1),
  rows: [...chart.matchAll(/<tr><th scope="row">.*?<\/th>(.*?)<\/tr>/g)].map((row) =>
    [...row[1].matchAll(/<td>([^<]*)<\/td>/g)].map((cell) => cell[1])
  ),
});

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

describe('trend lines by provider', () => {
  test('each metric keeps its lane, with one line per provider in the provider’s colour', () => {
    const data = answer();
    const chart = render(data);
    expect(chart.match(/--ink:/g)).toHaveLength(3);
    const labels = new Map(data.providers.map((p) => [p.key, p.label]));
    const providers = [...new Set(data.provider_timeline!.map((p) => p.provider))];
    expect(table(chart).columns).toHaveLength(3 * providers.length);
    const legend = chart.slice(chart.indexOf('<ul'), chart.indexOf('</ul>'));
    expect(legend.match(/<li /g)).toHaveLength(providers.length);
    for (const provider of providers) expect(legend).toContain(labels.get(provider) ?? provider);
    expect(chart).toContain('stroke:var(--claude-color)');
    expect(chart).toContain('stroke:var(--codex-color)');
    expect(chart).not.toContain('stroke:var(--analytics-');
  });

  test('lines sharing a lane share its scale', () => {
    const data = answer();
    const at = data.timeline[0].bucket_ms;
    const [part] = data.provider_timeline!;
    data.timeline = [data.timeline[0]];
    data.provider_timeline = [
      { ...part, provider: 'claude', bucket_ms: at, calls: 100 },
      { ...part, provider: 'codex', bucket_ms: at, calls: 50 },
    ];
    const chart = render(data);
    const y = (ink: string) =>
      Number(chart.match(new RegExp(`M[\\d.]+,([\\d.]+) l0.01,0" style="stroke:${ink}`))![1]);
    // 230 is zero and 10 the top: half the value stands half as high.
    expect(230 - y('var\\(--codex-color\\)')).toBeCloseTo(
      (230 - y('var\\(--claude-color\\)')) / 2,
      5
    );
  });

  test('a provider absent from a bucket is quiet only when the range is fully retained', () => {
    const data = answer();
    const at = data.timeline[0].bucket_ms;
    data.provider_timeline = data.provider_timeline!.filter(
      (p) => p.provider !== 'codex' || p.bucket_ms !== at
    );
    const cell = (complete: boolean) => {
      data.coverage.raw_complete = complete;
      const { columns, rows } = table(render(data));
      // A fully retained range draws every hour from its start; otherwise only recorded ones.
      const row = complete ? Math.floor(at / 3_600_000) - Math.floor(data.from_ms / 3_600_000) : 0;
      return rows[row][columns.findIndex((name) => /codex/i.test(name))];
    };
    expect(cell(false)).toBe('Unavailable');
    expect(cell(true)).toBe('0');
  });

  test('dashes tell more than two providers apart, and the busiest keeps the solid line', () => {
    const data = answer();
    const legend = (chart: string) => {
      const list = chart.slice(chart.indexOf('<ul'), chart.indexOf('</ul>'));
      return list.split('<li ').slice(1);
    };
    data.providers = data.providers.map((p) => ({ ...p, calls: p.key === 'codex' ? 900 : 1 }));
    const three = legend(render(data));
    expect(three[0]).toContain('--codex-color');
    expect(three.map((item) => item.includes('stroke-dasharray'))).toEqual([false, true, true]);
    data.provider_timeline = data.provider_timeline!.filter((p) => p.provider !== 'antigravity');
    expect(legend(render(data)).join()).not.toContain('stroke-dasharray');
  });

  // Gemini and Antigravity share an ink; the ranks are where a plain cycle would repeat a dash.
  test.each([
    ['first and fourth', ['gemini', 'claude', 'codex', 'antigravity']],
    ['third and sixth', ['claude', 'codex', 'gemini', 'xai', 'kimi', 'antigravity']],
  ])('two providers in one colour never share a dash: %s', (_, ranked) => {
    const data = answer();
    const [part] = data.provider_timeline!;
    data.providers = ranked.map((key, i) => ({
      ...data.providers[0],
      key,
      label: key,
      calls: 9 - i,
    }));
    data.provider_timeline = ranked.map((provider) => ({ ...part, provider }));
    const chart = render(data);
    const legend = chart.slice(chart.indexOf('<ul'), chart.indexOf('</ul>'));
    const strokes = [...legend.matchAll(/<line [^>]*>/g)].map(([line]) => line);
    expect(strokes).toHaveLength(ranked.length);
    expect(new Set(strokes).size).toBe(ranked.length);
  });

  test('the cost tab splits its one plot; a server without provider costs shows no invented ones', () => {
    const data = answer();
    expect(table(render(data, 'cost')).rows.flat().join()).toContain('$');
    data.provider_timeline!.forEach((p) => delete p.cost_usd);
    for (const complete of [false, true]) {
      data.coverage.raw_complete = complete;
      expect(table(render(data, 'cost')).rows.flat().join()).not.toContain('$');
    }
  });

  test('the switch appears only where the answer can split the graph', () => {
    const data = answer();
    for (const tab of ['overview', 'tokens', 'cost'] as const)
      expect(render(data, tab, 'metric')).toContain('By provider');
    expect(render(data, 'performance')).not.toContain('By provider');
    delete data.provider_timeline;
    const chart = render(data);
    expect(chart).not.toContain('By provider');
    expect(chart).toContain('stroke:var(--analytics-');
  });
});
