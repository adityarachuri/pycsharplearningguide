/**
 * Durable Object persisting the runtime maintenance flag.
 *
 * Deliberately a plain class (no `cloudflare:workers` import) so it stays unit-testable
 * under Vitest; Wrangler only requires an exported class with a `constructor(ctx, env)`
 * signature, registered via the `[[migrations]]` entry in wrangler.toml.
 */

import { isMaintenanceState, jsonResponse, type MaintenanceState } from './maintenance';

export interface DurableObjectStorageLike {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
}

export interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
}

const STATE_KEY = 'maintenance-state';

export class MaintenanceDO {
  private readonly storage: DurableObjectStorageLike;

  constructor(ctx: DurableObjectStateLike, _env: unknown) {
    this.storage = ctx.storage;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== '/state') {
      return jsonResponse({ error: 'not_found' }, 404);
    }
    if (request.method === 'GET') {
      const state = (await this.storage.get(STATE_KEY)) as MaintenanceState | undefined;
      return jsonResponse(state ?? null, 200);
    }
    if (request.method === 'PUT' || request.method === 'POST') {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: 'invalid_json' }, 400);
      }
      if (!isMaintenanceState(body)) {
        return jsonResponse({ error: 'invalid_state' }, 400);
      }
      await this.storage.put(STATE_KEY, body);
      return jsonResponse(body, 200);
    }
    return jsonResponse({ error: 'method_not_allowed' }, 405);
  }
}
