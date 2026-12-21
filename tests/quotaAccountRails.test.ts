import { describe, expect, test } from 'bun:test';
import type { QuotaPool } from '../src/domain/quotaPool/types';
import { poolWindowId } from '../src/domain/quotaWindows/lanes';
import { accountRails, countedLimit } from '../src/features/quotaPool/model/accountRails';

const weekly = { window: 'weekly' as const };
const pool = (provider: string, accounts: Array<Record<string, number | null>>) =>
  ({
    provider,
    accounts: accounts.map((limits) => ({
      windows: Object.entries(limits).map(([id, remainingPercent]) => ({ id, remainingPercent })),
    })),
  }) as unknown as QuotaPool;
const claudeWeekly = poolWindowId('claude', 'weekly');
const codexWeekly = poolWindowId('codex', 'weekly');

describe('accounts tables share their columns across cards', () => {
  test('the widest card sets the column count, whatever the order', () => {
    const codex = pool('codex', [{ [codexWeekly]: 30 }]);
    const claude = pool('claude', [{ [claudeWeekly]: 96, fable: 96 }, { 'five-hour': 80 }]);
    expect(accountRails([codex, claude], weekly)).toEqual({
      columns: 3,
      slots: 0,
      countedLow: false,
    });
    expect(accountRails([claude, codex], weekly).columns).toBe(3);
  });
  test('a Low counted limit in one card reserves the slot in every card', () => {
    const codex = pool('codex', [{ [codexWeekly]: 90 }]);
    const claude = pool('claude', [{ [claudeWeekly]: 1, 'five-hour': 0 }]);
    expect(accountRails([codex, claude], weekly)).toEqual({
      columns: 2,
      slots: 2,
      countedLow: true,
    });
    expect(accountRails([codex], weekly).countedLow).toBe(false);
  });
  test('an unavailable reading takes a slot; a page with no limits still has one column', () => {
    expect(accountRails([pool('claude', [{ fable: null }])], weekly).slots).toBe(1);
    expect(accountRails([pool('claude', [])], weekly)).toEqual({
      columns: 1,
      slots: 0,
      countedLow: false,
    });
  });
  test('a provider with no pool profile counts no limit', () => {
    expect(countedLimit({ provider: 'kimi' } as QuotaPool, weekly)).toBeUndefined();
  });
});
