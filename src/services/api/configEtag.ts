/**
 * The hub's config tag in the strong form If-Match needs, or null when it is not one usable tag.
 * It is a hash of the config file, and nginx marks it weak (`W/`) whenever it compresses the
 * answer; the hash still names the same config.
 */
export function strongConfigTag(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return /^(?:W\/)?("[^"\s]+")$/.exec(value.trim())?.[1] ?? null;
}
