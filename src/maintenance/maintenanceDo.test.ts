import { describe, expect, it } from 'vitest';
import { MaintenanceDO, type DurableObjectStateLike } from './maintenanceDo';
import type { MaintenanceState } from './maintenance';

function createDO() {
  const store = new Map<string, unknown>();
  const ctx: DurableObjectStateLike = {
    storage: {
      get: async (key: string) => store.get(key),
      put: async (key: string, value: unknown) => {
        store.set(key, value);
      },
    },
  };
  return { durableObject: new MaintenanceDO(ctx, {}), store };
}

describe('MaintenanceDO', () => {
  it('returns null state when nothing is stored', async () => {
    const { durableObject } = createDO();
    const response = await durableObject.fetch(new Request('https://do/state'));
    expect(response.status).toBe(200);
    expect(await response.json()).toBeNull();
  });

  it('round-trips state through PUT and GET', async () => {
    const { durableObject } = createDO();
    const state: MaintenanceState = {
      enabled: true,
      since: '2026-01-01T00:00:00.000Z',
      message: 'm',
    };
    const put = await durableObject.fetch(
      new Request('https://do/state', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(state),
      }),
    );
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual(state);
    const get = await durableObject.fetch(new Request('https://do/state'));
    expect(await get.json()).toEqual(state);
  });

  it('accepts POST as a write method', async () => {
    const { durableObject } = createDO();
    const state: MaintenanceState = { enabled: false, since: null, message: null };
    const response = await durableObject.fetch(
      new Request('https://do/state', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(state),
      }),
    );
    expect(response.status).toBe(200);
  });

  it('rejects invalid JSON bodies', async () => {
    const { durableObject } = createDO();
    const response = await durableObject.fetch(
      new Request('https://do/state', { method: 'PUT', body: 'not json' }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_json' });
  });

  it('rejects bodies that are not valid maintenance state', async () => {
    const { durableObject } = createDO();
    const bodies = [
      '5',
      'null',
      '{"enabled":"yes"}',
      '{"enabled":true,"since":5,"message":null}',
      '{"enabled":true,"since":null,"message":5}',
    ];
    for (const body of bodies) {
      const response = await durableObject.fetch(
        new Request('https://do/state', { method: 'PUT', body }),
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_state' });
    }
  });

  it('accepts a valid state with null since/message', async () => {
    const { durableObject, store } = createDO();
    const state: MaintenanceState = { enabled: false, since: null, message: null };
    const response = await durableObject.fetch(
      new Request('https://do/state', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(state),
      }),
    );
    expect(response.status).toBe(200);
    expect(store.get('maintenance-state')).toEqual(state);
  });

  it('rejects unsupported methods on /state', async () => {
    const { durableObject } = createDO();
    const response = await durableObject.fetch(
      new Request('https://do/state', { method: 'DELETE' }),
    );
    expect(response.status).toBe(405);
    expect(await response.json()).toEqual({ error: 'method_not_allowed' });
  });

  it('returns 404 for unknown paths', async () => {
    const { durableObject } = createDO();
    const response = await durableObject.fetch(new Request('https://do/other'));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not_found' });
  });
});
