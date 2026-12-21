import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '../src/i18n';
import type { PoolAccount, PoolDashboard } from '../src/domain/quotaPool/types';
import { AccountRow } from '../src/features/quotaPool/AccountRow';
import { QUOTA_LAYOUTS } from '../src/features/quotaPool/model/viewState';
import {
  findPoolResetFile,
  heldExpiries,
  groupHeldResets,
  heldResetKinds,
  heldResets,
  sumResetKinds,
  poolResetReasonKey,
  poolResetStatus,
  markSpent,
  wasSpent,
} from '../src/features/quotaPool/resetAccounts';
import { signInExpired } from '../src/features/quotaPool/model/signInExpired';
import type { AuthFileItem } from '../src/types';

const id = (source: string, provider: string, index: string) =>
  `${source}:${provider}:${createHash('sha256').update(`${provider}\0${index}`).digest('hex')}`;
const file = (index: unknown, provider = 'codex') =>
  ({ name: 'fixture.json', auth_index: index, type: provider }) as AuthFileItem;

describe('pool reset credential matching', () => {
  test('matches the server SHA-256 identity for each provider and source', () => {
    for (const provider of ['claude', 'codex'] as const) {
      const credential = file('42', provider);
      expect(
        findPoolResetFile([credential], 'source-a', provider, id('source-a', provider, '42'))
      ).toBe(credential);
      expect(
        findPoolResetFile([credential], 'source-b', provider, id('source-a', provider, '42'))
      ).toBeUndefined();
    }
  });
  test('matches only the source-qualified identity, never a legacy row id', () => {
    // A migrated row keeps `${provider}:${digest}` as its id; the server sends its current
    // identity separately, and that is the only form the page accepts.
    const legacy = `claude:${createHash('sha256').update('claude\u00007').digest('hex')}`;
    const credential = file('7', 'claude');
    expect(findPoolResetFile([credential], 'claude-primary', 'claude', legacy)).toBeUndefined();
    expect(
      findPoolResetFile([credential], 'claude-primary', 'claude', `claude-primary:${legacy}`)
    ).toBe(credential);
    expect(findPoolResetFile([credential], 'claude-primary', 'claude', null)).toBeUndefined();
  });
  test('normalizes numeric and camelCase indices without matching names', () => {
    const credential = { name: 'different.json', provider: 'codex', authIndex: 42 } as AuthFileItem;
    expect(findPoolResetFile([credential], 's', 'codex', id('s', 'codex', '42'))).toBe(credential);
    expect(findPoolResetFile([file(' 42 ')], 's', 'codex', id('s', 'codex', '42'))).toBeDefined();
  });
  test('reads the provider the way every other screen does, ignoring case and spelling', () => {
    const credential = file('42', ' Codex ');
    expect(findPoolResetFile([credential], 's', 'codex', id('s', 'codex', '42'))).toBe(credential);
  });
  test('rejects missing indices, wrong providers and ambiguous credentials', () => {
    const account = id('s', 'codex', '42');
    expect(findPoolResetFile([file(null)], 's', 'codex', account)).toBeUndefined();
    expect(
      findPoolResetFile([{ ...file('42'), provider: 'claude' }], 's', 'codex', account)
    ).toBeUndefined();
    expect(findPoolResetFile([file('42', 'claude')], 's', 'codex', account)).toBeUndefined();
    expect(findPoolResetFile([file('42'), file('42')], 's', 'codex', account)).toBeUndefined();
  });
});

describe('pool reset disabled reasons', () => {
  test('maps each blocker to a visible translated reason', () => {
    for (const blocker of ['not_limited', 'cooldown', 'paused', 'not_applicable'] as const) {
      expect(poolResetReasonKey(blocker)).toBe(`quota_pool.reset_${blocker}`);
    }
    expect(poolResetReasonKey('ineligible:organization')).toBe('quota_pool.reset_ineligible');
    expect(poolResetReasonKey('ineligible:unknown')).toBe('quota_pool.reset_ineligible');
    expect(poolResetReasonKey(null)).toBe('quota_pool.reset_unavailable');
  });
});

test('manual reset state table separates held credits, usability and tab requests', () => {
  const base = { available: 2, usable: 2, blocker: null, nextExpiryAtMs: 123, observedAtMs: 1 };
  expect(poolResetStatus(null, 'codex', false)).toBeNull();
  for (const provider of ['codex', 'claude'] as const) {
    for (const blocker of [
      null,
      'not_limited',
      'cooldown',
      'paused',
      'not_applicable',
      'ineligible:org',
    ] as const) {
      expect(
        poolResetStatus({ ...base, available: 0, usable: 0, blocker }, provider, false)
      ).toEqual({ valueKey: 'quota_pool.reset_none', statusKey: null, early: false });
      expect(poolResetStatus({ ...base, usable: 0, blocker }, provider, false)).toEqual({
        valueKey: 'quota_pool.reset_held',
        statusKey:
          provider === 'codex' && blocker === 'not_applicable'
            ? 'quota_pool.reset_early_status'
            : poolResetReasonKey(blocker),
        early: provider === 'codex' && blocker === 'not_applicable',
      });
    }
    expect(poolResetStatus(base, provider, false)).toEqual({
      valueKey: 'quota_pool.reset_held',
      statusKey: 'quota_pool.reset_usable',
      early: false,
    });
    expect(poolResetStatus({ ...base, usable: 1 }, provider, false)?.statusKey).toBe(
      'quota_pool.reset_usable_count'
    );
    expect(poolResetStatus(base, provider, true)).toEqual({
      valueKey: 'quota_pool.reset_requested',
      statusKey: 'quota_pool.reset_spent',
      early: false,
    });
  }
});

test('tab requests expire only when the server reading catches up', () => {
  const before = Date.now() - 1;
  expect(wasSpent('spent-fixture', before)).toBe(false);
  markSpent('spent-fixture');
  expect(wasSpent('spent-fixture', before)).toBe(true);
  expect(wasSpent('spent-fixture', Date.now())).toBe(false);
});

test('held expiries list each future expiry soonest first, never more than the resets held', () => {
  const base = { available: 3, usable: 3, blocker: null, nextExpiryAtMs: 200, observedAtMs: 1 };
  expect(heldExpiries({ ...base, expiries: [200, 300, 400] }, 100)).toEqual([200, 300, 400]);
  // An expiry that has passed since the reading is gone, and the list never outgrows the count.
  expect(heldExpiries({ ...base, expiries: [200, 300, 400] }, 250)).toEqual([300, 400]);
  expect(heldExpiries({ ...base, available: 1, expiries: [200, 300] }, 100)).toEqual([200]);
  // A reading from before per-reset detail still shows its one known expiry.
  expect(heldExpiries(base, 100)).toEqual([200]);
  expect(heldExpiries({ ...base, nextExpiryAtMs: null }, 100)).toEqual([]);
});

test('held resets keep each kind beside its expiry after passed ones drop off', () => {
  const base = { available: 3, usable: 3, blocker: null, nextExpiryAtMs: 200, observedAtMs: 1 };
  const resets = { ...base, expiries: [200, 300, 400], kinds: ['full', 'fable', 'fable'] as const };
  expect(heldResets({ ...resets, kinds: [...resets.kinds] }, 250)).toEqual([
    { at: 300, kind: 'fable' },
    { at: 400, kind: 'fable' },
  ]);
  // A reading from before kinds were recorded lists expiries without one.
  expect(heldResets({ ...base, expiries: [200] }, 100)).toEqual([{ at: 200 }]);
  // A kind list that doesn't match the expiries one for one is ignored rather than misaligned.
  expect(heldResets({ ...base, expiries: [200, 300], kinds: ['fable'] }, 100)).toEqual([
    { at: 200 },
    { at: 300 },
  ]);
});

test('held reset kinds count each kind, standard kinds before Fable', () => {
  const base = { available: 4, usable: 4, blocker: null, nextExpiryAtMs: 200, observedAtMs: 1 };
  const resets = {
    ...base,
    expiries: [200, 300, 400, 400],
    kinds: ['fable', 'weekly', 'fable', 'fable'] as ('fable' | 'weekly')[],
  };
  expect(heldResetKinds(resets, 100)).toEqual([
    { kind: 'weekly', count: 1 },
    { kind: 'fable', count: 3 },
  ]);
  // A reset with no date or no kind leaves the split unknown, so the plain count stands.
  expect(heldResetKinds({ ...resets, available: 5 }, 100)).toBeNull();
  expect(heldResetKinds({ ...base, expiries: [200, 300, 400, 400] }, 100)).toBeNull();
  // One that lapsed since the reading is no longer held, but the reading still counts it.
  expect(heldResetKinds(resets, 250)).toBeNull();
});

test('reset kind totals add across accounts and stay unknown if any account is', () => {
  const weekly = [{ kind: 'weekly' as const, count: 1 }];
  const mixed = [
    { kind: 'full' as const, count: 1 },
    { kind: 'fable' as const, count: 2 },
  ];
  expect(sumResetKinds([weekly, mixed, weekly])).toEqual([
    { kind: 'weekly', count: 2 },
    { kind: 'full', count: 1 },
    { kind: 'fable', count: 2 },
  ]);
  expect(sumResetKinds([weekly, null])).toBeNull();
  expect(sumResetKinds([])).toBeNull();
});

test('identical resets group into one line with a count, keeping where each run starts', () => {
  const held = [
    { at: 200, kind: 'weekly' as const },
    { at: 300, kind: 'fable' as const },
    { at: 300, kind: 'fable' as const },
    { at: 300, kind: 'weekly' as const },
  ];
  expect(groupHeldResets(held)).toEqual([
    { at: 200, kind: 'weekly', count: 1, first: 0 },
    { at: 300, kind: 'fable', count: 2, first: 1 },
    { at: 300, kind: 'weekly', count: 1, first: 3 },
  ]);
  // Kinds that end together may interleave; each kind still collects into one line.
  expect(
    groupHeldResets([
      { at: 300, kind: 'weekly' as const },
      { at: 300, kind: 'fable' as const },
      { at: 300, kind: 'weekly' as const },
    ])
  ).toEqual([
    { at: 300, kind: 'weekly', count: 2, first: 0 },
    { at: 300, kind: 'fable', count: 1, first: 1 },
  ]);
  // Codex resets carry no kind; equal expiries still group.
  expect(groupHeldResets([{ at: 5 }, { at: 5 }])).toEqual([{ at: 5, count: 2, first: 0 }]);
});

describe('pool row sign-in expiry', () => {
  const account = { status: 'error' as const, sourceAccountId: id('s', 'claude', '42') };
  const rejected = {
    ...file('42', 'claude'),
    status: 'error',
    statusMessage: 'unauthorized (refresh token invalid)',
  } as AuthFileItem;
  test('an unreadable account whose hub credential lost its refresh token must sign in again', () => {
    expect(signInExpired([rejected], 's', 'claude', account)).toBe(rejected);
  });
  test('any other failure, a healthy row or an unknown credential stays generic', () => {
    const rateLimited = { ...rejected, statusMessage: '{"error":{"type":"rate_limit_error"}}' };
    expect(signInExpired([rateLimited], 's', 'claude', account)).toBeUndefined();
    expect(
      signInExpired([rejected], 's', 'claude', { ...account, status: 'stale' })
    ).toBeUndefined();
    expect(signInExpired([rejected], 'other', 'claude', account)).toBeUndefined();
    expect(signInExpired(undefined, 's', 'claude', account)).toBeUndefined();
    expect(signInExpired([rejected], undefined, 'claude', account)).toBeUndefined();
  });
});

describe('pool card reads the sign-in state it shows', () => {
  const card = readFileSync('src/features/quotaPool/PoolCard.tsx', 'utf8');
  const hook = readFileSync('src/features/quotaPool/usePoolSignIn.ts', 'utf8');
  const details = readFileSync('src/features/quotaPool/AccountDetails.tsx', 'utf8');
  test('a newly failing account re-reads a credential list that may be cached from before', () => {
    // ensureLoaded keeps a cached list, and the poll only notices added or removed credentials.
    expect(hook).toContain('useCredentialInventoryStore.getState().refresh();');
    expect(hook).toContain('}, [sourceOwnerId, errorIds]);');
    expect(hook).not.toContain('ensureLoaded(sourceOwner)');
  });
  test("signing in again starts the provider's sign-in on this page, on the pool's own hub", () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
    const signIn = read('../src/features/quotaPool/PoolSignIn.tsx');
    const pendingTab = read('../src/features/quotaPool/usePendingTab.ts');
    const flows = read('../src/features/oauth/hooks/useOAuthFlows.ts');
    expect(hook).toContain("sourceView?.status === 'ready' ? sourceView.session : null");
    // The click names the expired account's credential, so the hub replaces exactly that file,
    // on the hub that holds it (browser check: tests/browser/signInAgain.browser.ts).
    expect(card).toContain('onSignIn={start && (() => start(account.id))}');
    expect(hook).toContain('const authIndex = expired.get(accountId);');
    expect(hook).toContain('targetAuthIndex: request.authIndex,');
    expect(card).toContain('{signIn.active && <PoolSignIn {...signIn.active} />}');
    expect(signIn).toContain('void flows.startAuth(card.id, targetAuthIndex);');
    // The card's action is always bound to one credential; another account is OAuth Login's.
    expect(signIn).toContain('targetAuthIndex: string;');
    expect(signIn).toContain('anotherAccount={false}');
    expect(flows).toContain(
      'const destination = targetAuthIndex ? session : destinationOf(provider);'
    );
    // The click opens the provider's tab itself (so it is not blocked) and cuts its opener; a tab
    // still blank is closed when the card goes or its hub session changes.
    expect(hook).toContain('const tab = usePendingTab(session);');
    expect(pendingTab).toContain("const opened = window.open('', '_blank');");
    expect(pendingTab).toContain('if (opened) opened.opener = null;');
    expect(pendingTab).toContain('useEffect(() => closeAny, [scope, closeAny]);');
    // Only a web page loads into the blank tab, which shares this page's origin until it does.
    expect(pendingTab).toContain("return protocol === 'https:' || protocol === 'http:';");
    expect(pendingTab).toContain('if (pending && isWebUrl(url)) pending.location.href = url;');
    // Each tab is bound to its click, so an older attempt never loads or closes a newer one's.
    expect(pendingTab).toContain('if (tab.current?.key !== key) return null;');
    // A click made on a hub session that has since dropped is never replayed.
    expect(hook).toContain('request && card && request.session === session');
    expect(signIn).toContain('<SourceDestination session={props.session}>');
    // Only a sign-in still waiting for the same credential is reopened; anything else starts again.
    expect(signIn).toContain(
      "if (state.status !== 'waiting' || startedFor.current !== targetAuthIndex) start();"
    );
    expect(signIn).toContain('if (state.url) tab.load(attemptOf.current, state.url);');
    expect(signIn).toContain("else if (state.status === 'error') tab.close(attemptOf.current);");
    // Without a built-in sign-in or a ready hub, it still opens OAuth Login on that hub.
    expect(details).toContain("to={oauthPath(pool.instanceId ?? '')}");
  });
  test('an expired sign-in is said on the row in every layout', async () => {
    await i18n.changeLanguage('en');
    const at = Date.UTC(2026, 10, 1);
    const account = {
      id: 'opaque-expired',
      label: 'Claude 1',
      disabled: false,
      status: 'error',
      observedAtMs: at,
      remainingPercent: null,
      resetAtMs: null,
      burnPointsPerHour: null,
      emptyAtMs: null,
      plan: { label: 'Max', capacityPoints: 2000, known: true },
      windows: [],
      resets: null,
    } as PoolAccount;
    for (const layout of QUOTA_LAYOUTS) {
      const row = (expired: boolean) =>
        renderToStaticMarkup(
          createElement(
            AccountRow,
            {
              account,
              dashboard: {
                nowMs: at,
                fromMs: at - 1,
                toMs: at + 1,
                window: 'weekly',
              } as PoolDashboard,
              layout,
              name: 'Claude 1',
              countedId: null,
              noLimitLabel: 'No weekly limit',
              expired,
              open: false,
              onToggle: () => {},
            },
            null
          )
        );
      expect(row(true)).toContain(i18n.t('quota_pool.signin_expired'));
      expect(row(false)).not.toContain(i18n.t('quota_pool.signin_expired'));
    }
  });
});
