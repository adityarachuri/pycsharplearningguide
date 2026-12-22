import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MAINTENANCE_MESSAGE,
  FALLBACK_MAINTENANCE_PAGE,
  handleRequest,
  htmlEscape,
  isHealthPath,
  normalizePath,
  renderMaintenancePage,
  resolveMaintenanceState,
  timingSafeEqual,
  wantsJson,
  type Env,
} from './maintenance';
import { MaintenanceDO } from './maintenanceDo';
import type { MaintenanceState } from './maintenance';

const TEMPLATE = '<html><body><p>{{MAINTENANCE_MESSAGE}}</p></body></html>';
const ON_STATE: MaintenanceState = {
  enabled: true,
  since: '2026-01-01T00:00:00.000Z',
  message: 'Back soon',
};

interface HarnessOptions {
  env?: Partial<Env>;
  seed?: MaintenanceState;
  assetsResponse?: Response;
  assetsError?: boolean;
  /** Durable Object stub rejects every call (store unreachable). */
  doBroken?: boolean;
  /** Durable Object stub answers non-OK to GET /state. */
  doReadFails?: boolean;
  /** Durable Object stub answers non-OK to writes. */
  doWriteFails?: boolean;
}

function createHarness(options: HarnessOptions = {}) {
  const store = new Map<string, unknown>();
  if (options.seed) store.set('maintenance-state', options.seed);
  const durableObject = new MaintenanceDO(
    {
      storage: {
        get: async (key: string) => store.get(key),
        put: async (key: string, value: unknown) => {
          store.set(key, value);
        },
      },
    },
    {},
  );
  const stub = {
    fetch: async (input: Request | string, init?: RequestInit): Promise<Response> => {
      const request = typeof input === 'string' ? new Request(input, init) : input;
      if (options.doBroken) throw new Error('DO unreachable');
      if (options.doReadFails && request.method === 'GET') {
        return new Response('boom', { status: 500 });
      }
      if (options.doWriteFails && request.method !== 'GET') {
        return new Response('boom', { status: 500 });
      }
      return durableObject.fetch(request);
    },
  };
  const assets = {
    fetch: vi.fn(async (_request: Request): Promise<Response> => {
      if (options.assetsError) throw new Error('assets down');
      return options.assetsResponse ?? new Response(TEMPLATE, { status: 200 });
    }),
  };
  const env: Env = {
    ASSETS: assets,
    MAINTENANCE: { idFromName: () => ({}), get: () => stub },
    ...options.env,
  };
  return { env, store, assets };
}

function jsonRequest(url: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json');
  return new Request(url, { ...init, headers });
}

describe('pure helpers', () => {
  it('normalizes trailing slashes but keeps the root', () => {
    expect(normalizePath('/')).toBe('/');
    expect(normalizePath('/__maintenance/')).toBe('/__maintenance');
    expect(normalizePath('/__maintenance')).toBe('/__maintenance');
  });

  it('recognizes the health endpoints', () => {
    expect(isHealthPath('/healthz')).toBe(true);
    expect(isHealthPath('/api/health')).toBe(true);
    expect(isHealthPath('/health')).toBe(true);
    expect(isHealthPath('/healthz/extra')).toBe(false);
  });

  it('negotiates JSON on the Accept header', () => {
    expect(
      wantsJson(new Request('https://x.test/', { headers: { accept: 'application/json' } })),
    ).toBe(true);
    expect(
      wantsJson(
        new Request('https://x.test/', { headers: { accept: 'text/html,application/xhtml+xml' } }),
      ),
    ).toBe(false);
    expect(wantsJson(new Request('https://x.test/'))).toBe(false);
  });

  it('escapes HTML special characters', () => {
    expect(htmlEscape(`a&b<c>d"e'f`)).toBe('a&amp;b&lt;c&gt;d&quot;e&#39;f');
  });

  it('compares strings in constant time', () => {
    expect(timingSafeEqual('abc', 'abc')).toBe(true);
    expect(timingSafeEqual('abc', 'abd')).toBe(false);
    expect(timingSafeEqual('abc', 'abcd')).toBe(false);
    expect(timingSafeEqual('abcd', 'abc')).toBe(false);
    expect(timingSafeEqual('', '')).toBe(true);
  });

  it('renders the maintenance page with an escaped message', () => {
    expect(renderMaintenancePage(TEMPLATE, 'We are <b>down</b>')).toBe(
      '<html><body><p>We are &lt;b&gt;down&lt;/b&gt;</p></body></html>',
    );
    expect(renderMaintenancePage('<html></html>', 'x')).toBe('<html></html>');
  });
});

describe('resolveMaintenanceState', () => {
  it('prefers a persisted runtime flag over the env override', async () => {
    const { env } = createHarness({
      seed: { enabled: false, since: null, message: null },
      env: { MAINTENANCE_MODE: 'true' },
    });
    expect(await resolveMaintenanceState(env)).toEqual({
      enabled: false,
      since: null,
      message: null,
    });
  });

  it('is disabled when nothing is configured', async () => {
    const { env, store } = createHarness();
    expect(await resolveMaintenanceState(env)).toEqual({
      enabled: false,
      since: null,
      message: null,
    });
    expect(store.size).toBe(0);
  });

  it('forces ON from MAINTENANCE_MODE and persists it', async () => {
    const { env, store } = createHarness({ env: { MAINTENANCE_MODE: 'true' } });
    const state = await resolveMaintenanceState(env);
    expect(state.enabled).toBe(true);
    expect(state.since).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(state.message).toBe(DEFAULT_MAINTENANCE_MESSAGE);
    expect(store.get('maintenance-state')).toEqual(state);
  });

  it('uses MAINTENANCE_MESSAGE for the boot override', async () => {
    const { env } = createHarness({
      env: { MAINTENANCE_MODE: 'true', MAINTENANCE_MESSAGE: 'Custom note' },
    });
    expect((await resolveMaintenanceState(env)).message).toBe('Custom note');
  });

  it('falls back to the env override when the store read fails', async () => {
    const { env } = createHarness({
      doReadFails: true,
      env: { MAINTENANCE_MODE: 'true' },
    });
    const state = await resolveMaintenanceState(env);
    expect(state.enabled).toBe(true);
  });

  it('serves the env override when the store is unreachable', async () => {
    const { env } = createHarness({ doBroken: true, env: { MAINTENANCE_MODE: 'true' } });
    const state = await resolveMaintenanceState(env);
    expect(state.enabled).toBe(true);
    expect(state.message).toBe(DEFAULT_MAINTENANCE_MESSAGE);
  });
});

describe('GET /__maintenance', () => {
  it('reports disabled state', async () => {
    const { env } = createHarness();
    const response = await handleRequest(new Request('https://x.test/__maintenance'), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: false, since: null, message: null });
  });

  it('reports enabled state with since and message', async () => {
    const { env } = createHarness({ seed: ON_STATE });
    const response = await handleRequest(new Request('https://x.test/__maintenance'), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      enabled: true,
      since: '2026-01-01T00:00:00.000Z',
      message: 'Back soon',
    });
  });

  it('falls back to the default message when enabled without one', async () => {
    const { env } = createHarness({
      seed: { enabled: true, since: '2026-01-01T00:00:00.000Z', message: null },
    });
    const response = await handleRequest(new Request('https://x.test/__maintenance'), env);
    expect(await response.json()).toEqual({
      enabled: true,
      since: '2026-01-01T00:00:00.000Z',
      message: DEFAULT_MAINTENANCE_MESSAGE,
    });
  });

  it('accepts a trailing slash', async () => {
    const { env } = createHarness();
    const response = await handleRequest(new Request('https://x.test/__maintenance/'), env);
    expect(response.status).toBe(200);
  });

  it('rejects non-GET methods', async () => {
    const { env } = createHarness();
    const response = await handleRequest(
      new Request('https://x.test/__maintenance', { method: 'POST' }),
      env,
    );
    expect(response.status).toBe(405);
  });
});

describe('POST /__maintenance/on|off', () => {
  const onUrl = 'https://x.test/__maintenance/on';
  const offUrl = 'https://x.test/__maintenance/off';

  it('rejects a missing Authorization header', async () => {
    const { env } = createHarness({ env: { MAINTENANCE_ADMIN_TOKEN: 'secret' } });
    const response = await handleRequest(new Request(onUrl, { method: 'POST' }), env);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'unauthorized' });
  });

  it('rejects a non-Bearer scheme', async () => {
    const { env } = createHarness({ env: { MAINTENANCE_ADMIN_TOKEN: 'secret' } });
    const response = await handleRequest(
      new Request(onUrl, { method: 'POST', headers: { authorization: 'Token secret' } }),
      env,
    );
    expect(response.status).toBe(401);
  });

  it('rejects a wrong token', async () => {
    const { env } = createHarness({ env: { MAINTENANCE_ADMIN_TOKEN: 'secret' } });
    const response = await handleRequest(
      new Request(onUrl, { method: 'POST', headers: { authorization: 'Bearer wrong' } }),
      env,
    );
    expect(response.status).toBe(401);
  });

  it('rejects everything when no admin token is configured', async () => {
    const { env } = createHarness();
    const response = await handleRequest(
      new Request(onUrl, { method: 'POST', headers: { authorization: 'Bearer secret' } }),
      env,
    );
    expect(response.status).toBe(401);
  });

  it('turns maintenance on without a body and persists it', async () => {
    const { env, store } = createHarness({ env: { MAINTENANCE_ADMIN_TOKEN: 'secret' } });
    const response = await handleRequest(
      new Request(onUrl, { method: 'POST', headers: { authorization: 'Bearer secret' } }),
      env,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as MaintenanceState;
    expect(body.enabled).toBe(true);
    expect(body.since).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(body.message).toBe(DEFAULT_MAINTENANCE_MESSAGE);
    expect(store.get('maintenance-state')).toEqual(body);
  });

  it('uses the JSON body message when provided', async () => {
    const { env, store } = createHarness({ env: { MAINTENANCE_ADMIN_TOKEN: 'secret' } });
    const response = await handleRequest(
      jsonRequest(onUrl, {
        method: 'POST',
        headers: { authorization: 'Bearer secret' },
        body: JSON.stringify({ message: 'Upgrading <db>' }),
      }),
      env,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as MaintenanceState;
    expect(body.message).toBe('Upgrading <db>');
    expect(store.get('maintenance-state')).toEqual(body);
  });

  it('prefers MAINTENANCE_MESSAGE over the default when no body is sent', async () => {
    const { env } = createHarness({
      env: { MAINTENANCE_ADMIN_TOKEN: 'secret', MAINTENANCE_MESSAGE: 'Env note' },
    });
    const response = await handleRequest(
      new Request(onUrl, { method: 'POST', headers: { authorization: 'Bearer secret' } }),
      env,
    );
    const body = (await response.json()) as MaintenanceState;
    expect(body.message).toBe('Env note');
  });

  it('rejects a non-JSON body', async () => {
    const { env } = createHarness({ env: { MAINTENANCE_ADMIN_TOKEN: 'secret' } });
    const response = await handleRequest(
      new Request(onUrl, {
        method: 'POST',
        headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
        body: 'not json',
      }),
      env,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_json' });
  });

  it('rejects a JSON body that is not an object with a string message', async () => {
    const { env } = createHarness({ env: { MAINTENANCE_ADMIN_TOKEN: 'secret' } });
    for (const raw of ['5', 'null', '{"message":5}']) {
      const response = await handleRequest(
        new Request(onUrl, {
          method: 'POST',
          headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
          body: raw,
        }),
        env,
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_body' });
    }
  });

  it('rejects non-POST methods', async () => {
    const { env } = createHarness({ env: { MAINTENANCE_ADMIN_TOKEN: 'secret' } });
    const response = await handleRequest(new Request(onUrl), env);
    expect(response.status).toBe(405);
  });

  it('turns maintenance off and clears since/message', async () => {
    const { env, store } = createHarness({
      seed: ON_STATE,
      env: { MAINTENANCE_ADMIN_TOKEN: 'secret' },
    });
    const response = await handleRequest(
      new Request(offUrl, { method: 'POST', headers: { authorization: 'Bearer secret' } }),
      env,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: false, since: null, message: null });
    expect(store.get('maintenance-state')).toEqual({ enabled: false, since: null, message: null });
  });

  it('returns 500 when the state store rejects the write', async () => {
    const { env } = createHarness({
      doBroken: true,
      env: { MAINTENANCE_ADMIN_TOKEN: 'secret' },
    });
    const response = await handleRequest(
      new Request(onUrl, { method: 'POST', headers: { authorization: 'Bearer secret' } }),
      env,
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'state_store_unavailable' });
  });

  it('returns 500 when the state store answers non-OK to the write', async () => {
    const { env } = createHarness({
      doWriteFails: true,
      env: { MAINTENANCE_ADMIN_TOKEN: 'secret' },
    });
    const response = await handleRequest(
      new Request(onUrl, { method: 'POST', headers: { authorization: 'Bearer secret' } }),
      env,
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'state_store_unavailable' });
  });
});

describe('maintenance ON responses', () => {
  it('serves the HTML page with the message for browsers', async () => {
    const { env, assets } = createHarness({ seed: ON_STATE });
    const response = await handleRequest(
      new Request('https://x.test/some/route', { headers: { accept: 'text/html' } }),
      env,
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('retry-after')).toBe('300');
    expect(response.headers.get('content-security-policy')).toBe(
      "default-src 'none'; style-src 'unsafe-inline'",
    );
    expect(await response.text()).toBe('<html><body><p>Back soon</p></body></html>');
    expect(assets.fetch).toHaveBeenCalledOnce();
    expect((assets.fetch.mock.calls[0]?.[0] as Request).url).toBe(
      'https://x.test/maintenance.html',
    );
  });

  it('serves the default message when the state has none', async () => {
    const { env } = createHarness({
      seed: { enabled: true, since: '2026-01-01T00:00:00.000Z', message: null },
    });
    const response = await handleRequest(new Request('https://x.test/'), env);
    expect(await response.text()).toContain(DEFAULT_MAINTENANCE_MESSAGE);
  });

  it('serves JSON when the request accepts application/json', async () => {
    const { env } = createHarness({ seed: ON_STATE });
    const response = await handleRequest(
      new Request('https://x.test/api/thing', { headers: { accept: 'application/json' } }),
      env,
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await response.json()).toEqual({
      error: 'maintenance',
      message: 'Back soon',
      since: '2026-01-01T00:00:00.000Z',
    });
  });

  it('serves HTML when no Accept header is present', async () => {
    const { env } = createHarness({ seed: ON_STATE });
    const response = await handleRequest(new Request('https://x.test/'), env);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
  });

  it('keeps health endpoints reachable and reports maintenance state', async () => {
    const { env } = createHarness({ seed: ON_STATE });
    for (const path of ['/healthz', '/api/health', '/health']) {
      const response = await handleRequest(new Request(`https://x.test${path}`), env);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        status: 'ok',
        maintenance: true,
        since: '2026-01-01T00:00:00.000Z',
        message: 'Back soon',
      });
    }
  });

  it('reports the default message on health endpoints when none is set', async () => {
    const { env } = createHarness({
      seed: { enabled: true, since: '2026-01-01T00:00:00.000Z', message: null },
    });
    const response = await handleRequest(new Request('https://x.test/healthz'), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: 'ok',
      maintenance: true,
      since: '2026-01-01T00:00:00.000Z',
      message: DEFAULT_MAINTENANCE_MESSAGE,
    });
  });

  it('falls back to the built-in page when the asset is missing', async () => {
    const { env } = createHarness({
      seed: ON_STATE,
      assetsResponse: new Response('nope', { status: 404 }),
    });
    const response = await handleRequest(new Request('https://x.test/'), env);
    expect(response.status).toBe(503);
    const body = await response.text();
    expect(body).toContain('Down for maintenance');
    expect(body).toContain('Back soon');
    expect(body).not.toBe(FALLBACK_MAINTENANCE_PAGE);
  });

  it('falls back to the built-in page when the asset fetch fails', async () => {
    const { env } = createHarness({ seed: ON_STATE, assetsError: true });
    const response = await handleRequest(new Request('https://x.test/'), env);
    expect(response.status).toBe(503);
    expect(await response.text()).toBe(
      renderMaintenancePage(FALLBACK_MAINTENANCE_PAGE, 'Back soon'),
    );
  });

  it('returns 503 when forced on via MAINTENANCE_MODE', async () => {
    const { env } = createHarness({ env: { MAINTENANCE_MODE: 'true' } });
    const response = await handleRequest(new Request('https://x.test/'), env);
    expect(response.status).toBe(503);
  });
});

describe('maintenance OFF pass-through', () => {
  it('passes every request through to the assets unchanged', async () => {
    const { env, assets } = createHarness();
    const request = new Request('https://x.test/section/food', { method: 'GET' });
    const response = await handleRequest(request, env);
    expect(assets.fetch).toHaveBeenCalledWith(request);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(TEMPLATE);
  });

  it('passes health endpoints through too', async () => {
    const { env, assets } = createHarness();
    await handleRequest(new Request('https://x.test/healthz'), env);
    expect(assets.fetch).toHaveBeenCalledOnce();
  });
});
