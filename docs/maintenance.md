# Maintenance mode

Every route can be switched to a maintenance page with **one step in production**, no
redeploy required. The site is a Cloudflare Workers static-assets project; a thin Worker
(`src/maintenance/worker.ts`, wired via `main` in `wrangler.toml` with
`assets.run_worker_first = true`) intercepts requests before the static assets.

## One-step enable / disable (production)

Runtime toggle — persisted in a small Durable Object (`MaintenanceDO`), applies
immediately to every isolate:

```sh
curl -X POST https://<host>/__maintenance/on \
  -H "Authorization: Bearer $MAINTENANCE_ADMIN_TOKEN"

curl -X POST https://<host>/__maintenance/off \
  -H "Authorization: Bearer $MAINTENANCE_ADMIN_TOKEN"
```

Boot-time override — Workers secrets apply without a redeploy:

```sh
npx wrangler secret put MAINTENANCE_MODE true    # force ON
npx wrangler secret put MAINTENANCE_MODE false   # back to runtime flag
```

Optional custom message shown on the page:

```sh
npx wrangler secret put MAINTENANCE_MESSAGE "Back at 14:00 UTC"
```

## Status endpoint

```sh
curl https://<host>/__maintenance
# { "enabled": true, "since": "2026-01-01T00:00:00.000Z", "message": "Back at 14:00 UTC" }
```

## Secrets / environment variables (names only — values via `wrangler secret put`)

| Name                      | Purpose                                                            |
| ------------------------- | ------------------------------------------------------------------ |
| `MAINTENANCE_MODE`        | `true` forces maintenance ON at boot (runtime flag wins once set). |
| `MAINTENANCE_MESSAGE`     | Custom text on the maintenance page.                               |
| `MAINTENANCE_ADMIN_TOKEN` | Bearer token required by `POST /__maintenance/on\|off`.            |

Never commit values; the admin token is compared in constant time and never logged.

## Behavior contract

- **ON**: every route except `/__maintenance`, `POST /__maintenance/on|off`, and the health
  endpoints (`/healthz`, `/api/health`, `/health`) returns **HTTP 503** with a
  self-contained HTML page (`public/maintenance.html`, inline CSS, no external assets) —
  or `{"error":"maintenance","message":...,"since":...}` when the request `Accept`s
  `application/json`. Health endpoints stay reachable and report `"maintenance": true`.
- **OFF**: zero behavior change — every request passes through to the static assets.
- Precedence: the persisted runtime flag (Durable Object) wins over `MAINTENANCE_MODE`
  once it has been set; before that, the env override decides at boot.

## Implementation

- `src/maintenance/worker.ts` — Worker entry (`main` in `wrangler.toml`).
- `src/maintenance/maintenance.ts` — request handling, content negotiation, state
  resolution.
- `src/maintenance/maintenanceDo.ts` — Durable Object holding the runtime flag
  (registered via the `[[migrations]]` entry in `wrangler.toml`).
- `public/maintenance.html` — the maintenance page; `{{MAINTENANCE_MESSAGE}}` is replaced
  with the HTML-escaped message.
