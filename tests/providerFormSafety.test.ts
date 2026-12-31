import { expect, test } from 'bun:test';
import { getKimiProtocolUrls } from '@/features/providers/kimi';
import { connectionFormTarget } from '@/features/providers/sponsorDefinitions';
import { buildProviderGroups } from '@/features/providers/useProviderWorkbench';
import { normalizeConfigResponse } from '@/services/api/transformers';

test('New on a connected partner edits its bundle instead of replacing it from a blank form', () => {
  const urls = getKimiProtocolUrls(undefined);
  const group = (config: Record<string, unknown>) =>
    buildProviderGroups(normalizeConfigResponse({ 'api-keys': config })).find(
      (item) => item.id === 'kimi'
    )!;
  const connected = group({
    claude: [{ name: 'k', 'base-url': urls.anthropic, keys: [{ 'api-key': 'a' }] }],
  });
  expect(connectionFormTarget(connected)).toEqual({
    mode: 'edit',
    resource: connected.resources[0],
  });
  expect(connectionFormTarget(group({}))).toEqual({ mode: 'create', resource: null });
});
