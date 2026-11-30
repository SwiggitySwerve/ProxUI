import type { BrowserContext } from '@playwright/test';
import { expect, test } from './credentialFlowHarness';

// A Claude credential kept on the Codex hub, whose sign-in expired. Ownership routing would send
// a new Claude login to the Claude hub; signing this credential in again must stay on its own hub
// and name it, so the hub replaces exactly that file.
const expired = {
  id: 'expired-claude.json',
  name: 'expired-claude.json',
  type: 'claude',
  provider: 'claude',
  auth_index: 'expired-7',
  email: 'expired@example.test',
  disabled: false,
  status: 'error',
  status_message: 'unauthorized (refresh token invalid)',
  source: 'file',
  size: 512,
  modtime: '2026-11-01T00:00:00.000Z',
};
const MISMATCH = 'Authenticated account does not match target credential';

/** Serves the expired credential and a fake provider sign-in; returns the sign-in starts seen. */
async function signInScenario(
  context: BrowserContext,
  origin: string,
  status: () => { status: 'wait' | 'error'; error?: string }
) {
  const starts: URL[] = [];
  const reply = (json: unknown) => ({ json, headers: { 'X-CPA-Version': 'v8.0.44' } });
  await context.route('**/codex/v8/management/credentials', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill(reply({ files: [expired] }))
      : route.fallback()
  );
  await context.route('**/v8/management/oauth/auth-url*', (route) => {
    starts.push(new URL(route.request().url()));
    return route.fulfill(
      reply({ status: 'ok', url: `${origin}/provider-sign-in`, state: 'fixture-state' })
    );
  });
  await context.route('**/v8/management/oauth/status*', (route) => route.fulfill(reply(status())));
  await context.route(`${origin}/provider-sign-in`, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>Provider sign-in</title>' })
  );
  return starts;
}

test('"Sign in again" on Auth Files signs that credential in again, on its own hub', async ({
  flow,
  context,
  baseURL,
}) => {
  const origin = new URL(baseURL!).origin;
  const starts = await signInScenario(context, origin, () => ({ status: 'wait' }));
  const page = await flow.open(context, '/auth-files');
  const card = page.locator('article', { hasText: 'expired-claude' });
  const tab = context.waitForEvent('page');
  await card.getByRole('button', { name: 'Sign in again' }).click();

  // The provider's page opens in a new tab that cannot reach back; the dialog stays here.
  const provider = await tab;
  await provider.waitForURL(`${origin}/provider-sign-in`);
  expect(await provider.evaluate(() => window.opener)).toBeNull();
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(await page.evaluate(() => window.location.hash)).toBe('#/auth-files');

  expect(starts).toHaveLength(1);
  expect(starts[0].pathname).toBe('/codex/v8/management/oauth/auth-url');
  expect(starts[0].searchParams.get('provider')).toBe('claude');
  expect(starts[0].searchParams.get('auth_index')).toBe('expired-7');
});

test('signing in as a different account says so in the dialog', async ({
  flow,
  context,
  baseURL,
}) => {
  const origin = new URL(baseURL!).origin;
  await signInScenario(context, origin, () => ({ status: 'error', error: MISMATCH }));
  const page = await flow.open(context, '/auth-files');
  const card = page.locator('article', { hasText: 'expired-claude' });
  const tab = context.waitForEvent('page');
  await card.getByRole('button', { name: 'Sign in again' }).click();
  await (await tab).waitForURL(`${origin}/provider-sign-in`);
  await expect(page.getByRole('dialog')).toContainText(MISMATCH);
});
