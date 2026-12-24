/** Anthropic renamed Max 5x to Max and Max 20x to Ultra. Profiles use both generations
 * of tier IDs. Keep the ID in history and share its meaning across pools and cards. */
const pro = { multiplier: 1, label: 'Pro', key: 'plan_pro' };
const max = { multiplier: 5, label: 'Max', key: 'plan_max' };
const ultra = { multiplier: 20, label: 'Ultra', key: 'plan_max20' };

export const CLAUDE_PLANS = {
  claude_pro: pro,
  default_claude_pro: pro,
  default_claude_max: max,
  default_claude_max_5x: { ...max, key: 'plan_max5' },
  default_claude_max_20x: ultra,
  default_claude_ultra: ultra,
};

export function claudePlanKey(tier: string | null): string | null {
  if (tier === 'claude_team') return 'plan_team';
  return tier && Object.prototype.hasOwnProperty.call(CLAUDE_PLANS, tier)
    ? CLAUDE_PLANS[tier as keyof typeof CLAUDE_PLANS].key
    : null;
}

/** A direct profile read also accepts older, custom-prefixed Max IDs. Team and Pro
 * have their own organization/flag precedence and cannot be inferred from a Max flag. */
export function claudeMaxTierKey(tier: string): string | null {
  const key = claudePlanKey(tier);
  if (key === 'plan_max' || key === 'plan_max5' || key === 'plan_max20') return key;
  if (tier.endsWith('claude_max_20x')) return ultra.key;
  if (tier.endsWith('claude_max_5x')) return CLAUDE_PLANS.default_claude_max_5x.key;
  return null;
}
