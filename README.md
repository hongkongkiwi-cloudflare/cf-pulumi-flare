# cf-pulumi-flare

A Pulumi-compatible state and update backend that runs on Cloudflare Workers. It
speaks the same HTTP API as Pulumi Cloud, so the stock `pulumi` CLI works without a
fork, wrapper, or custom provider.

Status: v0.2.0. The CLI compatibility path is proven end to end against
`pulumi v3.280.0`; it covers stacks, updates, service secrets, console, webhooks
with retries, automation dispatch, drift checks, retention cleanup, and key
rotation.

## What works

| Command                                     | Notes                                                            |
| ------------------------------------------- | ---------------------------------------------------------------- |
| `pulumi login <url>`                        | Access token from `PULUMI_ACCESS_TOKEN` or `pulumi login` prompt |
| `pulumi whoami`                             | Token owner and organization                                     |
| `pulumi stack init/ls/select/rm`            | Org/project/stack namespaces, tags                               |
| `pulumi up`                                 | Combined `begin-update`, full checkpoints, service secrets       |
| `pulumi preview` / `refresh` / `destroy`    | Same update engine and lease model                               |
| `pulumi config set --secret`                | Server-side envelope encryption                                  |
| `pulumi stack output` / `export` / `import` | Checkpoints in R2                                                |
| `pulumi stack history`                      | Update history from D1                                           |

Each stack also gets:

- **Console** — a read-only operator UI (stacks, updates, resources, events, audit, drift).
- **Dispatch** — `POST /api/v1/.../dispatch` triggers a GitHub Actions workflow for
  `update`, `preview`, `refresh`, or `destroy`.
- **Drift** — cron-dispatched previews, reported back by the workflow and shown per stack.
- **Webhooks** — admin-managed HTTPS endpoints with HMAC-SHA256 signatures and a D1
  retry queue.
- **Cleanup** — scheduled and admin-triggered removal of expired leases, old audit
  rows, retained stack versions, retried webhook deliveries, and orphaned R2
  checkpoint objects.

Not implemented: ESC / `pulumi env`, the package registry, policy packs, delta
checkpoints, journaling, a built-in deployment runner, and approval gates. Those
endpoints return 404 or an explicit "unsupported" error. Deployments and PR
previews are covered by GitHub Actions templates instead.

## Local development

Requirements: Node 22.22+, pnpm 11, the Pulumi CLI, and Wrangler (installed as a
dependency).

```sh
git clone https://github.com/hongkongkiwi-cloudflare/cf-pulumi-flare.git
cd cf-pulumi-flare
pnpm install
cp packages/api/.dev.vars.example packages/api/.dev.vars
# fill BOOTSTRAP_TOKEN and a base64 32-byte ENCRYPTION_MASTER_KEY
openssl rand -base64 32   # use for both values

pnpm db:migrate:local
pnpm dev                  # http://127.0.0.1:8787

curl -X POST http://127.0.0.1:8787/api/setup \
  -H "Authorization: Bearer $BOOTSTRAP_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"org":"acme","login":"admin"}'
# returns a flare_<id>.<secret> token
```

Then point the CLI at it:

```sh
export PULUMI_ACCESS_TOKEN=flare_...
export PULUMI_BACKEND_URL=http://127.0.0.1:8787
pulumi login http://127.0.0.1:8787
pulumi stack init acme/my-project/prod
pulumi up --yes
```

### Compatibility check

`pnpm compat` starts a fresh local Worker, applies migrations to an isolated
state directory, and drives the real CLI through login, stack lifecycle, updates,
secrets, export/import, webhook retries, cleanup, and destroy. Run it after touching
routing, auth, checkpoint handling, webhooks, cleanup, or migrations.

## Console

The console is a separate Worker that only calls the read-only `/api/v1` routes.

```sh
cd apps/console
printf 'CONSOLE_PASSWORD=%s\nFLARE_TOKEN=%s\nFLARE_API_URL=http://127.0.0.1:8787\n' \
  "$(openssl rand -base64 24)" "flare_..." > .dev.vars
pnpm dev        # http://127.0.0.1:8788, HTTP Basic auth
```

`FLARE_TOKEN` should be a **read-only** token (`role: read` at setup time). Create
one with:

```sh
curl -X POST "$FLARE/api/setup" -H "Authorization: Bearer $BOOTSTRAP_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"org":"acme","login":"console","role":"read","tokenName":"console"}'
```

Deploy with `pnpm --filter @flare/console exec wrangler deploy`, then set
`CONSOLE_PASSWORD` and `FLARE_TOKEN` as Worker secrets and `FLARE_API_URL` as a
var. The console fails closed when `CONSOLE_PASSWORD` is unset.

To use Cloudflare Access instead of Basic auth, set `CF_ACCESS_TEAM_DOMAIN`
(`team.cloudflareaccess.com`) and `CF_ACCESS_AUD` (the Access application's
audience tag). When both are present, Basic auth is disabled and every request
must carry a valid `cf-access-jwt-assertion`; the Worker verifies the audience,
expiry and ES256 signature against the team's JWKS. Requests without a valid
assertion get 403, including requests arriving outside Access.

## Webhooks

Create a webhook with an admin token:

```sh
curl -X POST "$FLARE/api/v1/webhooks" -H "Authorization: token $ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"name":"ci","url":"https://hooks.example.com/events","project":"*","stack":"*","events":["stack.create","update.complete","drift.report"]}'
```

The response includes a one-time signing secret. Deliveries are sent
asynchronously and carry `X-Flare-Event`, `X-Flare-Delivery`,
`X-Flare-Timestamp`, and `X-Flare-Signature`. The signature is `sha256=<hex>`
over the HMAC-SHA256 of `<timestamp>.<body>` using the webhook secret. URLs must
use HTTPS; HTTP is allowed only on loopback for local tests. Use
`POST /api/v1/webhooks/:id/test` to send a test event.

Allowed events are `*`, `stack.create`, `stack.delete`, `stack.rename`,
`stack.import`, `update.complete`, `drift.report`, and `dispatch`. `project` and
`stack` scopes default to `*`.

Failed deliveries stay in a D1 retry queue. Cleanup retries due deliveries with
exponential backoff controlled by `WEBHOOK_MAX_ATTEMPTS` (default `5`) and
`WEBHOOK_RETRY_BASE_SECONDS` (default `30`). Retries reuse the delivery ID and
body but sign with a fresh timestamp. The webhook list shows the pending count.

## Cleanup and retention

`wrangler.jsonc` schedules cleanup daily at 03:07 UTC and drift scans every 15
minutes. You can also run cleanup from the API:

```sh
curl -X POST "$FLARE/api/v1/admin/cleanup" -H "Authorization: token $ADMIN_TOKEN"
```

Cleanup removes:

- expired update leases
- audit rows older than `AUDIT_RETENTION_DAYS` (default `90`, `0` disables)
- stack versions older than `VERSION_RETENTION_DAYS` or beyond
  `VERSION_RETENTION_MAX_VERSIONS` (default `0`, disabled; the current stack
  version is always kept)
- retries due webhook deliveries
- unreferenced R2 version objects older than `ORPHAN_GRACE_SECONDS` (default
  `3600`)

The orphan scan is incremental. Each run scans at most `CLEANUP_MAX_OBJECTS` R2
objects (default `10000`, `0` scans all) and saves its cursor in D1 so the next
run continues where the last one stopped. The response includes
`orphanScanComplete`.

## Deploy

```sh
cd packages/api
pnpm exec wrangler d1 create cf-pulumi-flare          # copy the database_id
pnpm exec wrangler r2 bucket create cf-pulumi-flare-state
# set database_id in wrangler.jsonc
pnpm exec wrangler d1 migrations apply cf-pulumi-flare --remote
pnpm exec wrangler secret put BOOTSTRAP_TOKEN
pnpm exec wrangler secret put ENCRYPTION_MASTER_KEY
pnpm exec wrangler deploy
```

`POST /api/setup` is the only bootstrap path. Disable it afterwards by removing
the `BOOTSTRAP_TOKEN` secret; existing tokens keep working.

Create scoped tokens with an admin token:

```sh
curl -X POST "$FLARE/api/v1/tokens" -H "Authorization: token $ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"name":"ci","role":"write"}'
```

`role` is `read`, `write`, or `admin`. Revoking or demoting the last active admin
token is refused, so a deployment cannot lock itself out. Token secrets are
returned once and only stored as SHA-256 hashes.

### Migrating a stack from Pulumi Cloud

The checkpoint embeds its secrets provider, so re-key the stack before exporting:

```sh
# still pointed at Pulumi Cloud
pulumi stack change-secrets-provider passphrase   # uses PULUMI_CONFIG_PASSPHRASE
pulumi stack export --stack acme/app/prod > state.json

# pointed at Flare
export PULUMI_BACKEND_URL=https://flare.example.com
pulumi login "$PULUMI_BACKEND_URL"
pulumi stack init acme/app/prod
pulumi stack import --file state.json
pulumi stack change-secrets-provider service      # re-encrypt under Flare
```

Do not skip the first re-key: the exported state is encrypted by the source
provider, and the new backend cannot decrypt it.

## Security

- Access tokens are `flare_<id>.<secret>`; only a SHA-256 of the secret is stored.
- Update leases use a separate random token, hashed in D1, with a 30-minute expiry
  and renewal.
- Each stack gets its own AES-256-GCM data key, wrapped by `ENCRYPTION_MASTER_KEY`
  and bound to the stack id as additional data.
- Tokens are scoped to one organization. Read-only tokens are rejected on writes.
- Checkpoints, events, and webhook secrets are never served from `/_cf/` or any
  static path; every read goes through authorization.
- Request bodies are streamed under `MAX_CHECKPOINT_BYTES` (default 90 MiB,
  clamped to 1-100 MiB) and oversized bodies return `413`.
- Every `/api/` response sets `Cache-Control: no-store`.

Do not commit `.dev.vars`, plaintext state, or real tokens. State lives in R2 and
D1, not in the repository.

### Rotating the master key

Stack data keys are wrapped by `ENCRYPTION_MASTER_KEY`. Rotation is one extra
secret and one API call:

```sh
pnpm exec wrangler secret put ENCRYPTION_MASTER_KEY_PREVIOUS   # the old key
pnpm exec wrangler secret put ENCRYPTION_MASTER_KEY            # the new key
curl -X POST "$FLARE/api/v1/admin/rotate-key" \
  -H "Authorization: token $ADMIN_TOKEN"                       # {"rotated": N}
pnpm exec wrangler secret delete ENCRYPTION_MASTER_KEY_PREVIOUS
```

While the previous key is set, reads of keys still wrapped under it succeed and
are rewrapped lazily on use. Remove the previous secret only after `rotate-key`
reports the expected count; afterwards old ciphertexts no longer decrypt.

## Configuration

| Variable                         | Notes                                                                    |
| -------------------------------- | ------------------------------------------------------------------------ |
| `BOOTSTRAP_TOKEN`                | Secret for `POST /api/setup`; remove after setup                         |
| `ENCRYPTION_MASTER_KEY`          | Base64 32-byte key for wrapping per-stack data keys                      |
| `ENCRYPTION_MASTER_KEY_PREVIOUS` | Old master key during rotation                                           |
| `MAX_CHECKPOINT_BYTES`           | Request body limit; default `94371840` (90 MiB), clamped to 1-100 MiB    |
| `AUDIT_RETENTION_DAYS`           | Audit retention for cleanup; default `90`, `0` keeps all                  |
| `VERSION_RETENTION_DAYS`         | Delete non-head stack versions older than this; default `0` disabled     |
| `VERSION_RETENTION_MAX_VERSIONS` | Keep at most this many latest versions per stack plus the head; default `0` |
| `ORPHAN_GRACE_SECONDS`           | Age before cleanup deletes unreferenced R2 version objects; default `3600` |
| `CLEANUP_MAX_OBJECTS`            | R2 objects scanned per cleanup run; default `10000`, `0` scans all       |
| `WEBHOOK_MAX_ATTEMPTS`           | Total delivery attempts before dropping a queued webhook; default `5`    |
| `WEBHOOK_RETRY_BASE_SECONDS`     | Initial webhook retry delay; default `30`                                |
| `GITHUB_TOKEN`                   | Fine-grained PAT for workflow dispatch                                   |
| `GITHUB_REPO`                    | Default GitHub repo for dispatch                                         |
| `GITHUB_WORKFLOW`                | Default workflow file for dispatch                                       |
| `GITHUB_REF`                     | Default workflow ref for dispatch                                        |
| `API_VERSION`                    | Version reported by the service                                          |

## Docs

- [Architecture](docs/architecture.md)
- [Protocol notes](docs/protocol.md) — the CLI behaviours that shaped the endpoints
- [Automation](docs/automation.md) — dispatch, drift cron, PR previews
- [Operations](docs/operations.md) — backup, restore, recovery, rotation

## License

Apache-2.0. Pulumi is a trademark of Pulumi Corporation. This project is
independent and not affiliated with or endorsed by Pulumi.
