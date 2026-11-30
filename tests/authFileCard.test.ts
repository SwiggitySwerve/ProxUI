import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { oauthPath } from '../src/features/oauth/oauthPath';

// The quota host binds CSS-module classes at import time, which Bun cannot render.
// Keep these source contracts small; browser checks cover the actual card interactions.
const source = readFileSync(
  new URL('../src/features/authFiles/components/AuthFileCard.tsx', import.meta.url),
  'utf8'
);
const styles = readFileSync(
  new URL('../src/features/authFiles/components/AuthFileCard.module.scss', import.meta.url),
  'utf8'
);

describe('auth file card presentation contract', () => {
  test('uses identity rather than logos or duplicate status badges', () => {
    expect(source).not.toContain('<img');
    expect(source).not.toContain('getAuthFileIcon');
    expect(source).not.toContain('stateBadge');
    expect(source).toContain('<h3');
    expect(source).toContain('{identity.primary}');
    expect(source).toContain('{identity.secondary ?? identity.fullName}');
  });

  test('uses one footer toggle and credential-specific accessible names', () => {
    const header = source.split('<header')[1].split('</header>')[0];
    const footer = source.split('<footer')[1].split('</footer>')[0];
    expect(source.match(/<ToggleSwitch/g)).toHaveLength(1);
    expect(header).not.toContain('<ToggleSwitch');
    expect(header).toContain("ariaLabel={t('auth_files.card_select', { name: file.name })}");
    expect(header).not.toContain('aria-label=');
    expect(footer).toContain('<ToggleSwitch');
    expect(footer).toContain("t('auth_files.card_toggle', { name: file.name })");
    expect(footer).toContain('checked={!file.disabled}');
    expect(source).toContain(
      'const statusBusy = statusUpdating[getAuthFileRefreshKey(file)] === true;'
    );
    expect(footer).toContain(
      'disabled={disableControls || isRuntimeOnly || statusBusy || isManualRefreshing}'
    );
    // A runtime credential's switch is shown disabled with the reason, never removed.
    expect(footer).toContain("t('auth_files.toggle_unavailable_runtime')");
  });

  test('dims disabled card content but keeps the re-enable controls clear', () => {
    expect(source).toContain("file.disabled === true ? styles.cardDisabled : ''");
    // The footer holds the actions and the notices: only the notices dim, never the actions.
    expect(styles).toMatch(
      /\.cardDisabled\s*>\s*:not\(\.foot\),\s*\.cardDisabled\s+\.notices\s*\{\s*opacity:\s*0\.68;/
    );
    expect(styles).not.toMatch(/\.cardDisabled\s*\{[^}]*opacity:/);
  });

  test('uses a plain-text weight tooltip while preserving the details link', () => {
    expect(source).toContain("title={t('auth_files.weight_tooltip')}");
    expect(source).not.toContain("title={t('auth_files.weight_hint')}");
    const detailsSource = readFileSync(
      new URL('../src/features/authFiles/components/AuthFileDetailsSheet.tsx', import.meta.url),
      'utf8'
    );
    // Details sheet: plain semantics in the InfoTip, the link sentence as a visible note.
    expect(detailsSource).toContain("hint={t('auth_files.weight_hint')}");
    expect(detailsSource).toContain('i18nKey="auth_files.weight_strategy_note"');

    for (const locale of ['en', 'zh-CN', 'zh-TW', 'ru', 'vi', 'ko']) {
      const { auth_files: messages } = JSON.parse(
        readFileSync(new URL(`../src/i18n/locales/${locale}.json`, import.meta.url), 'utf8')
      ) as { auth_files: Record<string, string> };
      expect(messages.weight_tooltip).toBeTruthy();
      expect(messages.weight_tooltip).not.toMatch(/<[^>]+>/);
      expect(messages.weight_hint).toBeTruthy();
      expect(messages.weight_hint).not.toMatch(/<[^>]+>/);
      expect(messages.weight_strategy_note).toMatch(/<settingsLink>[^<]+<\/settingsLink>/);
    }
  });

  test('retains individual management actions and warning detail', () => {
    for (const handler of [
      'onShowModels(file)',
      'onDownload(file.name)',
      'onManualRefresh(file)',
      'onCooldownReset(file)',
      'onOpenPrefixProxyEditor(file)',
      'onDelete(file.name)',
    ]) {
      expect(source).toContain(handler);
    }
    expect(source).toContain('{statusWarning && (');
    expect(source).toContain('title={rawStatusMessage}');
    expect(source).toContain('showManualRefreshButton');
    expect(source).toContain('file.disabled ||');
  });
});

describe('auth file card sign-in expiry', () => {
  test('an expired sign-in offers a way to sign in again, from the warning itself', () => {
    const warning = source.split('{statusWarning && (')[1].split('<AuthFileCooldownSection')[0];
    expect(warning).toContain("statusWarning.kind === 'signin_expired'");
    // The provider's sign-in opens from the click itself, for a credential it can name.
    expect(warning).toContain('signInCard && signInAuthIndex ? (');
    expect(warning).toContain('onClick={startSignIn}');
    // A provider with no built-in sign-in still goes to OAuth Login, which names the hub.
    expect(warning).toContain('to={oauthPath(session.owner.instanceId)}');
    expect(warning).toContain("{t('quota_pool.signin_again')}");
    expect(styles).toContain('.warningAction {');
  });

  test('signing in again opens the sign-in here, not on the OAuth Login page', () => {
    expect(source).toContain('const signInTab = usePendingTab(session);');
    expect(source).toMatch(/signInTab\.open\(count\);\s+setSignInCount\(count\);/);
    expect(source).toContain('<PoolSignIn');
    expect(source).toContain('session={session}');
    expect(source).toContain('request={signInCount}');
    expect(source).toContain('tab={signInTab}');
    // It names this credential, so the hub replaces exactly that file.
    expect(source).toContain(
      "const signInAuthIndex = normalizeAuthIndex(file.authIndex ?? file['auth_index']);"
    );
    expect(source).toContain('targetAuthIndex={signInAuthIndex}');
  });

  test('only a built-in credential type gets the built-in sign-in', () => {
    // The display alias folds a `grok` plugin onto xAI; the raw type keeps it on OAuth Login.
    const lookup = source.split('const signInCard = ')[1].split(';')[0];
    expect(lookup).toContain(
      "canonicalCredentialProvider(String(file.type ?? file.provider ?? ''))"
    );
    expect(lookup).not.toContain('providerKey');
  });

  test('"View Auth Files" closes the sign-in, even when already on Auth Files', () => {
    const signIn = readFileSync(
      new URL('../src/features/quotaPool/PoolSignIn.tsx', import.meta.url),
      'utf8'
    );
    expect(signIn).toMatch(
      /onViewAuthFiles=\{\(\) => \{\s+close\(\);\s+navigate\('\/auth-files'\);/
    );
  });
});

test('OAuth Login links name their hub', () => {
  // A sign-in on the default hub would save the credential on the wrong one.
  expect(oauthPath('claude primary')).toBe('/oauth?source=claude%20primary');
});
