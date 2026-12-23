import { describe, expect, test } from 'bun:test';
import {
  accountSlope,
  SLOPE_BOTTOM,
  SLOPE_TOP,
  slopeLabels,
} from '../src/features/quotaPool/model/accountSlope';

/** One pixel an hour from the start of the range; now is at 100 px, the range ends at 1,000. */
const base = {
  percent: 50,
  endPercent: null,
  emptyAtMs: null,
  resetAtMs: 500,
  nowMs: 100,
  toMs: 1000,
  x: (atMs: number) => atMs,
};
const MIDDLE = (SLOPE_TOP + SLOPE_BOTTOM) / 2;

describe('accountSlope', () => {
  test('an account that runs out falls to empty, stays there, and comes back at its reset', () => {
    expect(accountSlope({ ...base, emptyAtMs: 200, endPercent: 0 })).toEqual({
      now: { x: 100, y: MIDDLE },
      end: { x: 200, y: SLOPE_BOTTOM },
      dry: { from: 200, to: 500 },
      reset: 500,
    });
  });

  test('one that lasts falls to what its rate leaves, or runs level without a rate', () => {
    const lasts = accountSlope({ ...base, percent: 100, endPercent: 50 });
    expect(lasts).toMatchObject({ now: { y: SLOPE_TOP }, end: { x: 500, y: MIDDLE }, dry: null });
    expect(accountSlope(base).end).toEqual({ x: 500, y: MIDDLE });
  });

  test('an empty one has only the dry stretch', () => {
    const slope = accountSlope({ ...base, percent: 0, emptyAtMs: 100 });
    expect(slope.end).toEqual(slope.now);
    expect(slope.dry).toEqual({ from: 100, to: 500 });
  });

  test('past the end of the range the line keeps its slope and shows no reset', () => {
    const slope = accountSlope({ ...base, percent: 100, endPercent: 0, resetAtMs: 1900 });
    expect(slope).toMatchObject({ end: { x: 1000, y: MIDDLE }, reset: null });
    const later = accountSlope({ ...base, percent: 100, emptyAtMs: 1900, resetAtMs: null });
    expect(later).toMatchObject({ end: { x: 1000, y: MIDDLE }, dry: null });
  });
});

describe('slopeLabels', () => {
  const out = ['Out Dec 23, 1:01 PM', 'Out Dec 23'];
  const back = ['back Dec 24, 7:00 AM', 'back Dec 24'];
  const words = { out, back, lasts: null };
  const lasts = { out: null, back: null, lasts: ['Lasts to Dec 28, 7:00 AM', 'Lasts to Dec 28'] };
  const texts = (labels: { text: string }[]) => labels.map((label) => label.text);

  test('one line after the reset, else split around it', () => {
    const slope = accountSlope({ ...base, emptyAtMs: 200 });
    expect(slopeLabels(slope, words, 1000)).toMatchObject([
      { text: `${out[0]} · ${back[0]}`, x: 509, anchor: 'start' },
    ]);
    const split = slopeLabels(slope, words, 700);
    expect(split).toMatchObject([
      { text: out[0], anchor: 'end' },
      { text: back[0], anchor: 'start' },
    ]);
    expect(split[0].y).toBe(split[1].y);
  });

  test('in a narrow row both facts stay, on two lines and with shorter dates', () => {
    const narrow = accountSlope({ ...base, emptyAtMs: 480 });
    expect(texts(slopeLabels(narrow, words, 650))).toEqual([out[0], back[0]]);
    const tight = slopeLabels(narrow, words, 600);
    expect(texts(tight)).toEqual([out[1], back[1]]);
    expect(tight[1].y - tight[0].y).toBeGreaterThan(14);
    // No room for both: when it runs out.
    expect(texts(slopeLabels(narrow, words, 576))).toEqual([out[1]]);
    expect(slopeLabels(narrow, words, 510)).toEqual([]);
  });

  test('beside a reset at the edge, the words go on the side of the line that has room', () => {
    const at = (percent: number, endPercent: number) =>
      slopeLabels(accountSlope({ ...base, percent, endPercent }), lasts, 510)[0]?.y;
    expect(at(95, 90)).toBeGreaterThan(MIDDLE);
    expect(at(20, 15)).toBeLessThan(MIDDLE + 6);
    // A steep line crosses the whole space: no words over it.
    const steep = accountSlope({ ...base, percent: 100, endPercent: 0, resetAtMs: 300 });
    expect(slopeLabels(steep, lasts, 310)).toEqual([]);
  });
});
