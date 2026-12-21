import type { PoolTrace } from '@/domain/quotaPool/types';
import { metricField, type ChartMode } from '../chartGeometry';

/**
 * A trace's value at a moment: the last reading up to now, and the line between projected points
 * after it. Null where nothing was read, so a gap never reads as a value.
 */
export function traceAt(
  trace: Pick<PoolTrace, 'recorded' | 'projected'>,
  atMs: number,
  nowMs: number,
  mode: ChartMode
): number | null {
  const field = metricField[mode];
  const points = atMs <= nowMs ? trace.recorded : mode === 'remaining' ? trace.projected : [];
  let index = -1;
  // At a reset two points share one moment; the later one is the value from then on.
  for (let i = 0; i < points.length && points[i].atMs <= atMs; i += 1) index = i;
  if (index < 0) return null;
  const from = points[index];
  const to = points[index + 1];
  const start = from[field];
  if (atMs <= nowMs) {
    // Past the last reading but before now there is nothing newer to show than that reading.
    return start;
  }
  if (!to) return from.atMs === atMs ? start : null;
  const end = to[field];
  if (start === null || end === null) return null;
  return start + ((end - start) * (atMs - from.atMs)) / (to.atMs - from.atMs);
}
