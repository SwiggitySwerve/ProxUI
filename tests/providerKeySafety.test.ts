import { afterEach, expect, test } from 'bun:test';
import { apiClient } from '@/services/api/client';
import { providersApi, type ProviderFamily } from '@/services/api/providers';
import { normalizeProviderGroups } from '@/services/api/transformers';
import * as workbench from '@/features/providers/useProviderWorkbench';
import type { ProviderEntryFormInput } from '@/features/providers/types';
import type { OpenAIProviderConfig, ProviderKeyConfig } from '@/types';
import { FIXTURE_ETAG, mockConditionalProviderWrites } from './helpers/conditionalProviderWrites';

mockConditionalProviderWrites();
const { get, put } = apiClient;
afterEach(() => Object.assign(apiClient, { get, put }));

/** The hub: applies If-Match with strong comparison, unconditional without the header. */
function backend(family: ProviderFamily, groups: Record<string, unknown>[], raced = false) {
  let stored = structuredClone(groups);
  let etag = FIXTURE_ETAG;
  apiClient.get = (async () => ({
    'api-keys': { [family]: structuredClone(stored) },
  })) as typeof get;
  apiClient.put = (async (
    _: string,
    data: typeof stored,
    options?: { headers?: Record<string, string> }
  ) => {
    if (raced) etag = '"someone-else-saved"';
    const match = options?.headers?.['If-Match'];
    if (match !== undefined && match !== etag)
      throw Object.assign(new Error('precondition_failed'), { status: 412 });
    stored = structuredClone(data);
  }) as unknown as typeof put;
  return { groups: () => stored };
}
const rows = (groups: unknown) => normalizeProviderGroups(groups) as ProviderKeyConfig[];
const compat = (keys: unknown[]) => ({
  name: 'compat',
  'base-url': 'https://example.invalid',
  keys,
});

test.each(['create', 'edit', 'disable', 'delete'] as const)(
  'OpenAI %s does not overwrite a save that landed after the read',
  async (operation) => {
    const groups = [compat([{ 'api-key': 'a' }])];
    const b = backend('openai-compatibility', groups, true);
    const [config] = await providersApi.getOpenAIProviders();
    const run = {
      create: () => providersApi.createOpenAIProvider({ ...config, name: 'second' }),
      edit: () => providersApi.updateOpenAIProvider(config.name, 0, { ...config, priority: 1 }),
      disable: () => providersApi.updateOpenAIProviderDisabled(0, true, config.source),
      delete: () => providersApi.deleteOpenAIProvider(0, config.source),
    };
    await expect(run[operation]()).rejects.toThrow('Provider configuration changed');
    expect(b.groups()).toEqual(groups);
  }
);

test.each(['create', 'edit', 'delete'] as const)(
  'native key %s does not overwrite a save that landed after the read',
  async (operation) => {
    const groups = [{ name: 'team', keys: [{ 'api-key': 'a' }] }];
    const b = backend('codex', groups, true);
    const [config] = rows(groups);
    const run = {
      create: () => providersApi.createCodexConfig({ apiKey: 'b' }),
      edit: () => providersApi.updateCodexConfig('a', undefined, { ...config, weight: 2 }),
      delete: () => providersApi.deleteCodexConfig('a', undefined, config.source),
    };
    await expect(run[operation]()).rejects.toThrow('Provider configuration changed');
    expect(b.groups()).toEqual(groups);
  }
);

test('a tag weakened by proxy compression still saves', async () => {
  const groups = [{ name: 'team', keys: [{ 'api-key': 'a' }] }];
  const b = backend('codex', groups);
  await providersApi.updateCodexConfig('a', undefined, { ...rows(groups)[0], weight: 2 });
  expect(b.groups()[0].keys).toEqual([{ 'api-key': 'a', weight: 2 }]);
});

test('changing one key endpoint does not reroute the other keys of its group', async () => {
  const group = {
    name: 'team',
    'base-url': 'https://old.invalid',
    priority: 4,
    keys: [{ 'api-key': 'a' }, { 'api-key': 'b', weight: 2 }],
  };
  const b = backend('claude', [group]);
  const [config] = rows([group]);
  await providersApi.updateClaudeConfig(config.apiKey, config.baseUrl, {
    ...config,
    baseUrl: 'https://new.invalid',
  });
  expect(b.groups()).toEqual([
    { ...group, keys: [{ 'api-key': 'b', weight: 2 }] },
    { ...group, name: 'claude-2', 'base-url': 'https://new.invalid', keys: [{ 'api-key': 'a' }] },
  ]);
});

test('editing visible OpenAI keys keeps keyless members and their routing settings', async () => {
  const hidden = { weight: 3, 'connection-pool': { enabled: true } };
  const tail = { 'api-key': '', 'proxy-url': 'direct' };
  const b = backend('openai-compatibility', [
    compat([{ 'api-key': 'remove' }, hidden, { 'api-key': 'edit' }, tail]),
  ]);
  const [config] = await providersApi.getOpenAIProviders();
  await providersApi.updateOpenAIProvider(config.name, 0, {
    ...config,
    apiKeyEntries: [{ ...config.apiKeyEntries[1], weight: 2 }, { apiKey: 'new' }],
  });
  expect(b.groups()[0].keys).toEqual([
    hidden,
    { 'api-key': 'edit', weight: 2 },
    tail,
    { 'api-key': 'new' },
  ]);
});

const input: ProviderEntryFormInput = {
  apiKey: '',
  name: 'compat',
  prefix: '',
  baseUrl: 'https://example.invalid',
  proxyUrl: '',
  headers: [],
  models: [],
  excludedModelsText: '',
  disabled: false,
};

test('a blank OpenAI row does not restore the key removed from that position', () => {
  const existing = {
    name: 'compat',
    baseUrl: 'https://example.invalid',
    apiKeyEntries: [{ apiKey: 'a' }, { apiKey: 'removed' }],
  } as OpenAIProviderConfig;
  const config = workbench.buildOpenAIConfig(
    {
      ...input,
      apiKeyEntries: [
        { apiKey: '', existingApiKey: 'a', sourceIndex: 0, proxyUrl: '' },
        { apiKey: ' ', proxyUrl: '' },
      ],
    },
    existing
  );
  expect(config.apiKeyEntries.map((entry) => entry.apiKey)).toEqual(['a']);
});

test('Claude keeps cloak fields the form does not show, and an explicit false', async () => {
  const opaque = { entrypoint: 'sdk-cli', 'system-prompt-prefix': 'fixture' };
  const b = backend('claude', [
    { name: 'team', keys: [{ 'api-key': 'a', cloak: { ...opaque, mode: 'auto' } }] },
  ]);
  const edit = (cloak?: ProviderKeyConfig['cloak']) =>
    providersApi.updateClaudeConfig('a', undefined, { ...rows(b.groups())[0], cloak });
  const cloak = () => (b.groups()[0].keys as Record<string, unknown>[])[0].cloak;
  await edit();
  expect(cloak()).toEqual(opaque);
  await edit({ cacheUserId: true });
  await edit({ cacheUserId: false });
  expect(cloak()).toEqual({ ...opaque, 'cache-user-id': false });
});
