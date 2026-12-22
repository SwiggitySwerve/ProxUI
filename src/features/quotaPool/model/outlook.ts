import type { PoolTrace } from '@/domain/quotaPool/types';

/** A scheduled reset with the forecast balance on both sides of it. */
export interface ResetStep {
  atMs: number;
  gainPoints: number;
  /** Null when the forecast shown doesn't reach this reset. */
  beforePoints: number | null;
  afterPoints: number | null;
}

/** What the server's forecast says is ahead of a pool, or of all of them added up. */
export interface Outlook {
  emptyAtMs: number | null;
  /** The first reset after it empties; null when none is scheduled in the range shown. */
  backAtMs: number | null;
  /** Every stretch it is empty in the range shown, the first one being the two dates above. */
  gaps: { emptyAtMs: number; backAtMs: number | null }[];
  /** Resets still ahead that add points, soonest first. */
  resets: ResetStep[];
}

export function outlook(
  trace: Pick<PoolTrace, 'poolEmptyAtMs' | 'resets' | 'projected'>,
  nowMs: number
): Outlook {
  const emptyAtMs = trace.poolEmptyAtMs;
  const gains = trace.resets.filter((reset) => reset.gainPoints > 0);
  const backAfter = (atMs: number) => gains.find((reset) => reset.atMs > atMs)?.atMs ?? null;
  const gaps: Outlook['gaps'] = [];
  if (emptyAtMs !== null) {
    gaps.push({ emptyAtMs, backAtMs: backAfter(emptyAtMs) });
    // A refill can run out again before the next one.
    trace.projected.forEach((point, index) => {
      const back = gaps[gaps.length - 1].backAtMs;
      const before = trace.projected[index - 1]?.remainingPoints;
      if (back !== null && point.atMs > back && point.remainingPoints === 0 && before)
        gaps.push({ emptyAtMs: point.atMs, backAtMs: backAfter(point.atMs) });
    });
  }
  return {
    emptyAtMs,
    backAtMs: gaps[0]?.backAtMs ?? null,
    gaps,
    resets: gains
      .filter((reset) => reset.atMs > nowMs)
      .map(({ atMs, gainPoints }) => {
        // The forecast holds two points at a reset: the balance before it, then after it.
        const sides = trace.projected.filter((point) => point.atMs === atMs);
        const known = sides.length > 1;
        return {
          atMs,
          gainPoints,
          beforePoints: known ? sides[0].remainingPoints : null,
          afterPoints: known ? sides[sides.length - 1].remainingPoints : null,
        };
      }),
  };
}
