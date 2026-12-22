/**
 * Maintenance mode for the assets-only Cloudflare Worker.
 *
 * Behavior contract (docs/maintenance.md):
 * - When ON, every route except `/__maintenance`, `POST /__maintenance/on|off` and the
 *   health endpoints returns HTTP 503: a self-contained HTML page (inline CSS), or
 *   `{"error":"maintenance",...}` when the request `Accept`s `application/json`.
 * - When OFF, every request passes through to the static assets unchanged.
 * - `MAINTENANCE_MODE=true` forces ON at boot; the persisted runtime flag (Durable
 *   Object) takes precedence once it has been set.
 */

export interface MaintenanceState {
  enabled: boolean;
  /** ISO-8601 timestamp of when maintenance was enabled, or null when disabled. */
  since: string | null;
  /** Custom message shown on the maintenance page, or null for the default. */
  message: string | null;
}

export function isMaintenanceState(value: unknown): value is MaintenanceState {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.enabled === 'boolean' &&
    (candidate.since === null || typeof candidate.since === 'string') &&
    (candidate.message === null || typeof candidate.message === 'string')
  );
}

export interface AssetsLike {
  fetch(request: Request): Promise<Response>;
}

/** Opaque Durable Object id; only ever produced by `idFromName`. */
export type DurableObjectIdLike = object;

export interface DurableObjectStubLike {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): DurableObjectIdLike;
  get(id: DurableObjectIdLike): DurableObjectStubLike;
}

export interface Env {
  ASSETS: AssetsLike;
  MAINTENANCE: DurableObjectNamespaceLike;
  MAINTENANCE_MODE?: string;
  MAINTENANCE_MESSAGE?: string;
  MAINTENANCE_ADMIN_TOKEN?: string;
}

export const DEFAULT_MAINTENANCE_MESSAGE =
  'We are down for scheduled maintenance. Please check back soon.';

export const HEALTH_PATHS: readonly string[] = ['/healthz', '/api/health', '/health'];

/** Placeholder inside public/maintenance.html that receives the (escaped) message. */
export const MESSAGE_PLACEHOLDER = '{{MAINTENANCE_MESSAGE}}';

/** Used only if the /maintenance.html asset cannot be served. Self-contained, inline CSS. */
export const FALLBACK_MAINTENANCE_PAGE = [
  '<!doctype html>',
  '<html lang="en">',
  '<head>',
  '<meta charset="utf-8" />',
  '<meta name="viewport" content="width=device-width, initial-scale=1" />',
  '<meta name="robots" content="noindex" />',
  '<title>Down for maintenance</title>',
  '<style>',
  'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;',
  "font-family:system-ui,-apple-system,'Segoe UI',sans-serif;background:#f6f4fb;color:#2d2440;",
  'text-align:center;padding:2rem}h1{font-size:1.5rem}p{max-width:36rem;line-height:1.5}',
  '</style>',
  '</head>',
  '<body>',
  '<main><h1>Down for maintenance</h1><p>' + MESSAGE_PLACEHOLDER + '</p></main>',
  '</body>',
  '</html>',
].join('\n');

const DO_BASE_URL = 'https://maintenance-do.internal';
const DO_NAME = 'global';
const STATE_PATH = '/state';

export function jsonResponse(
  body: unknown,
  status: number,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

export function normalizePath(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
}

export function isHealthPath(pathname: string): boolean {
  return HEALTH_PATHS.includes(pathname);
}

export function wantsJson(request: Request): boolean {
  return (request.headers.get('accept') ?? '').includes('application/json');
}

export function htmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Constant-time string comparison (only the length leaks, never the content). */
export function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

export function renderMaintenancePage(template: string, message: string): string {
  return template.replaceAll(MESSAGE_PLACEHOLDER, htmlEscape(message));
}

function publicStatus(state: MaintenanceState): {
  enabled: boolean;
  since: string | null;
  message: string | null;
} {
  return {
    enabled: state.enabled,
    since: state.enabled ? state.since : null,
    message: state.enabled ? (state.message ?? DEFAULT_MAINTENANCE_MESSAGE) : null,
  };
}

async function readRuntimeState(env: Env): Promise<MaintenanceState | null> {
  try {
    const stub = env.MAINTENANCE.get(env.MAINTENANCE.idFromName(DO_NAME));
    const response = await stub.fetch(`${DO_BASE_URL}${STATE_PATH}`);
    if (!response.ok) return null;
    return (await response.json()) as MaintenanceState | null;
  } catch {
    return null;
  }
}

async function writeRuntimeState(env: Env, state: MaintenanceState): Promise<void> {
  const stub = env.MAINTENANCE.get(env.MAINTENANCE.idFromName(DO_NAME));
  const response = await stub.fetch(`${DO_BASE_URL}${STATE_PATH}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(state),
  });
  if (!response.ok) throw new Error('maintenance state write failed');
}

function envBootState(env: Env): MaintenanceState {
  const enabled = env.MAINTENANCE_MODE === 'true';
  return {
    enabled,
    since: enabled ? new Date().toISOString() : null,
    message: enabled ? (env.MAINTENANCE_MESSAGE ?? DEFAULT_MAINTENANCE_MESSAGE) : null,
  };
}

/**
 * Precedence: a persisted runtime flag (Durable Object, reachable) wins over the
 * boot-time env override. When no runtime state exists yet, `MAINTENANCE_MODE` /
 * `MAINTENANCE_MESSAGE` decide and the result is persisted so `since` stays stable.
 */
export async function resolveMaintenanceState(env: Env): Promise<MaintenanceState> {
  const runtime = await readRuntimeState(env);
  if (runtime) return runtime;
  const boot = envBootState(env);
  if (boot.enabled) {
    try {
      await writeRuntimeState(env, boot);
    } catch {
      // State store unreachable: serve the env-derived state without persisting.
    }
  }
  return boot;
}

export function isAuthorized(request: Request, token: string | undefined): boolean {
  if (!token) return false;
  const header = request.headers.get('authorization') ?? '';
  if (!header.toLowerCase().startsWith('bearer ')) return false;
  return timingSafeEqual(header.slice('bearer '.length), token);
}

async function handleToggle(request: Request, env: Env, enable: boolean): Promise<Response> {
  if (!isAuthorized(request, env.MAINTENANCE_ADMIN_TOKEN)) {
    return jsonResponse({ error: 'unauthorized' }, 401);
  }
  let message: string | null = null;
  const raw = await request.text();
  if (raw.length > 0) {
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return jsonResponse({ error: 'invalid_json' }, 400);
    }
    if (
      typeof body !== 'object' ||
      body === null ||
      typeof (body as Record<string, unknown>).message !== 'string'
    ) {
      return jsonResponse({ error: 'invalid_body' }, 400);
    }
    message = (body as { message: string }).message;
  }
  const state: MaintenanceState = enable
    ? {
        enabled: true,
        since: new Date().toISOString(),
        message: message ?? env.MAINTENANCE_MESSAGE ?? DEFAULT_MAINTENANCE_MESSAGE,
      }
    : { enabled: false, since: null, message: null };
  try {
    await writeRuntimeState(env, state);
  } catch {
    return jsonResponse({ error: 'state_store_unavailable' }, 500);
  }
  return jsonResponse(publicStatus(state), 200);
}

async function loadMaintenanceTemplate(request: Request, env: Env): Promise<string> {
  try {
    const assetUrl = new URL('/maintenance.html', request.url);
    const response = await env.ASSETS.fetch(new Request(assetUrl.toString(), { method: 'GET' }));
    if (response.ok) return await response.text();
  } catch {
    // Fall through to the built-in page below.
  }
  return FALLBACK_MAINTENANCE_PAGE;
}

export async function maintenanceResponse(
  request: Request,
  env: Env,
  state: MaintenanceState,
): Promise<Response> {
  const headers = new Headers({ 'cache-control': 'no-store', 'retry-after': '300' });
  const message = state.message ?? DEFAULT_MAINTENANCE_MESSAGE;
  if (wantsJson(request)) {
    headers.set('content-type', 'application/json; charset=utf-8');
    return new Response(JSON.stringify({ error: 'maintenance', message, since: state.since }), {
      status: 503,
      headers,
    });
  }
  headers.set('content-type', 'text/html; charset=utf-8');
  // The page is fully self-contained (inline CSS); allow exactly that and nothing else.
  headers.set('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'");
  const html = renderMaintenancePage(await loadMaintenanceTemplate(request, env), message);
  return new Response(html, { status: 503, headers });
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const path = normalizePath(new URL(request.url).pathname);

  if (path === '/__maintenance') {
    if (request.method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);
    return jsonResponse(publicStatus(await resolveMaintenanceState(env)), 200);
  }

  if (path === '/__maintenance/on' || path === '/__maintenance/off') {
    if (request.method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
    return handleToggle(request, env, path === '/__maintenance/on');
  }

  const state = await resolveMaintenanceState(env);
  if (!state.enabled) {
    return env.ASSETS.fetch(request);
  }
  if (isHealthPath(path)) {
    return jsonResponse(
      {
        status: 'ok',
        maintenance: true,
        since: state.since,
        message: state.message ?? DEFAULT_MAINTENANCE_MESSAGE,
      },
      200,
      { 'cache-control': 'no-store' },
    );
  }
  return maintenanceResponse(request, env, state);
}
