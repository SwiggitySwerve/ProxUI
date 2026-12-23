/** Where one account's quota line runs in its row: down to empty, along the bottom, back at the reset. */

export const SLOPE_HEIGHT = 52;
/** 100% and 0% in the row; the labels sit between them. */
export const SLOPE_TOP = 8;
export const SLOPE_BOTTOM = 44;

const CHAR_PX = 6.6;
const GAP_PX = 9;
/** Words over the dry stretch, clear of its dots. */
const OVER_DRY = SLOPE_BOTTOM - 9;

export interface Point {
  x: number;
  y: number;
}
export interface AccountSlope {
  now: Point;
  /** Where the line stops falling: empty, the reset, or the end of the range. */
  end: Point;
  /** With nothing left, until the reset or the end of the range. */
  dry: { from: number; to: number } | null;
  /** The reset, when it is in range. */
  reset: number | null;
}

export function accountSlope({
  percent,
  endPercent,
  emptyAtMs,
  resetAtMs,
  nowMs,
  toMs,
  x,
}: {
  percent: number;
  /** What its own rate leaves at the reset; null without a rate, which draws it level. */
  endPercent: number | null;
  emptyAtMs: number | null;
  resetAtMs: number | null;
  nowMs: number;
  toMs: number;
  x: (atMs: number) => number;
}): AccountSlope {
  const y = (value: number) =>
    SLOPE_BOTTOM - ((SLOPE_BOTTOM - SLOPE_TOP) * Math.min(100, Math.max(0, value))) / 100;
  const stopMs = Math.max(nowMs, Math.min(resetAtMs ?? toMs, toMs));
  const reset = resetAtMs !== null && resetAtMs > nowMs && resetAtMs <= toMs ? x(resetAtMs) : null;
  if (emptyAtMs !== null && emptyAtMs <= nowMs) {
    const now = { x: x(nowMs), y: y(0) };
    return { now, end: now, dry: { from: now.x, to: x(stopMs) }, reset };
  }
  const now = { x: x(nowMs), y: y(percent) };
  const runsOut = emptyAtMs !== null && (resetAtMs === null || emptyAtMs < resetAtMs);
  // The line's far end, which may lie past the range: the part inside keeps its slope.
  const farMs = runsOut ? emptyAtMs : (resetAtMs ?? toMs);
  const far = runsOut ? 0 : Math.min(percent, endPercent ?? percent);
  const endMs = Math.min(farMs, stopMs);
  const share = farMs > nowMs ? (endMs - nowMs) / (farMs - nowMs) : 1;
  return {
    now,
    end: { x: x(endMs), y: y(percent + (far - percent) * share) },
    dry: runsOut && emptyAtMs < stopMs ? { from: x(emptyAtMs), to: x(stopMs) } : null,
    reset,
  };
}

export interface SlopeLabel {
  text: string;
  x: number;
  y: number;
  anchor: 'start' | 'end';
}

/** One fact in its words, longest first; a narrow row takes a shorter one. */
export type SlopeWords = readonly string[];

/**
 * The words beside the line, where they clear it: after the reset if there is room, else over the
 * dry stretch, else on two lines, else in the space the line leaves. What fits nowhere is left out;
 * the row's hidden text and its details say it.
 */
export function slopeLabels(
  slope: AccountSlope,
  /** `out` is null for an account that lasts, `back` and `lasts` without a reset. */
  words: { out: SlopeWords | null; back: SlopeWords | null; lasts: SlopeWords | null },
  width: number
): SlopeLabel[] {
  const size = (text: string) => text.length * CHAR_PX;
  const middle = (SLOPE_TOP + SLOPE_BOTTOM) / 2 + 4;
  const { now, end, dry, reset } = slope;
  const after = (text: string, y = middle): SlopeLabel[] =>
    reset !== null && reset + GAP_PX + size(text) <= width
      ? [{ text, x: reset + GAP_PX, y, anchor: 'start' }]
      : [];
  const over = (text: string): SlopeLabel[] =>
    dry && dry.to - dry.from >= size(text) + 2 * GAP_PX
      ? [{ text, x: dry.to - GAP_PX, y: OVER_DRY, anchor: 'end' }]
      : [];
  /** The longest wording that `place` finds room for. */
  const fit = (texts: SlopeWords, place: (text: string) => SlopeLabel[]) =>
    texts.map(place).find((labels) => labels.length) ?? [];

  if (words.out) {
    const { out, back } = words;
    if (!back) return fit(out, over);
    const whole = `${out[0]} · ${back[0]}`;
    const options = [
      [after(whole)],
      [over(out[0]), after(back[0], OVER_DRY)],
      [over(whole)],
      [fit(out, (text) => after(text, middle - 9)), fit(back, (text) => after(text, middle + 8))],
      // Only one of them fits: when it runs out matters more.
      [fit(out, over)],
      [fit(out, (text) => after(text))],
    ];
    return options.find((parts) => parts.every((part) => part.length))?.flat() ?? [];
  }
  if (!words.lasts) return [];
  const right = end.x - GAP_PX;
  const at = (px: number) => now.y + ((end.y - now.y) * (px - now.x)) / Math.max(1, end.x - now.x);
  const inside = (text: string): SlopeLabel[] => {
    const left = right - size(text);
    if (left < now.x + GAP_PX) return [];
    // The line only falls, so its ends over the words bound it.
    const [high, low] = [at(left), at(right)];
    const y = low <= middle - 2 ? SLOPE_BOTTOM - 6 : high >= middle - 4 ? high - 6 : null;
    return y === null ? [] : [{ text, x: right, y, anchor: 'end' }];
  };
  return fit(words.lasts, (text) => [...after(text), ...inside(text)].slice(0, 1));
}
