import { CLAUDE_PLANS } from './claudePlans';
import type { BuiltInPoolProviderId } from './types';

export const POINTS_PER_UNIT = 100;

/** The collector and the quota guide share the same tier IDs, labels and weights.
 * ChatGPT plans count double since 12 Dec 2026. Both Pro 100 and Pro 200 report "pro".
 * Google names both Ultra tiers alike, so the ID determines the weight. */
export const BUILT_IN_PLANS: Record<
  BuiltInPoolProviderId,
  { brand: string; tiers: Record<string, { multiplier: number; label: string }> }
> = {
  claude: { brand: 'Claude', tiers: CLAUDE_PLANS },
  antigravity: {
    brand: 'Google AI',
    tiers: {
      'g1-pro-tier': { multiplier: 1, label: 'Pro' },
      'g1-ultra-tier': { multiplier: 20, label: 'Ultra' },
      'g1-ultra-lite-tier': { multiplier: 5, label: 'Ultra Lite' },
    },
  },
  codex: {
    brand: 'ChatGPT',
    tiers: {
      plus: { multiplier: 2, label: 'Plus' },
      pro: { multiplier: 20, label: 'Pro' },
      promax: { multiplier: 50, label: 'Pro 500' },
    },
  },
};

/** One row per point value. Older IDs for the same plan share a single name. */
export function planWeightRows() {
  const byPoints = new Map<number, Set<string>>();
  for (const { brand, tiers } of Object.values(BUILT_IN_PLANS)) {
    for (const { label, multiplier } of Object.values(tiers)) {
      const points = multiplier * POINTS_PER_UNIT;
      const names = byPoints.get(points) ?? new Set<string>();
      names.add(`${brand} ${label}`);
      byPoints.set(points, names);
    }
  }
  return [...byPoints]
    .sort(([a], [b]) => a - b)
    .map(([points, names]) => ({
      points,
      names: [...names],
    }));
}
