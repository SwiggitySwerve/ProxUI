import { afterEach, beforeEach } from 'bun:test';
import { apiClient } from '@/services/api/client';

/** nginx weakens the hub's strong tag whenever it compresses the JSON answer. */
export const FIXTURE_ETAG = '"fixture"';

/** Serve a suite's mocked config GET through getRaw too, the way the hub's proxy answers it. */
export function mockConditionalProviderWrites() {
  const { getRaw } = apiClient;
  beforeEach(() => {
    apiClient.getRaw = (async (url: string) => ({
      data: await apiClient.get(url),
      headers: { etag: `W/${FIXTURE_ETAG}` },
    })) as unknown as typeof getRaw;
  });
  afterEach(() => {
    apiClient.getRaw = getRaw;
  });
}
