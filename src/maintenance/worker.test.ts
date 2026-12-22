import { describe, expect, it } from 'vitest';
import worker, { MaintenanceDO } from './worker';
import { handleRequest, type Env } from './maintenance';

describe('worker entry point', () => {
  it('re-exports the Durable Object class for Wrangler', () => {
    expect(typeof MaintenanceDO).toBe('function');
    expect(MaintenanceDO.name).toBe('MaintenanceDO');
  });

  it('delegates fetch to the request handler', async () => {
    const assetResponse = new Response('<html>app</html>', { status: 200 });
    const env: Env = {
      ASSETS: { fetch: async () => assetResponse },
      MAINTENANCE: {
        idFromName: () => ({}),
        get: () => ({
          fetch: async () => new Response('null', { status: 200 }),
        }),
      },
    };
    const request = new Request('https://x.test/');
    const response = await worker.fetch(request, env);
    expect(response).toBe(assetResponse);
    // Same path through the exported handler, for parity.
    const direct = await handleRequest(request, env);
    expect(direct.status).toBe(200);
  });
});
