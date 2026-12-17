# Architecture

```
pulumi CLI ──token──> API Worker ──> D1    stacks, versions, updates, leases, tokens, audit
                         │
                         └────────> R2    staging + immutable checkpoints, event batches
```

One Worker, two bindings. No Durable Objects, no Queues: the update protocol is
request/response, and the CLI drives progress.

## Request path

1. `Authorization: token flare_<id>.<secret>` → token row, SHA-256 compare, org
   scope. Every stack, update and crypto route resolves the organization first.
2. Update-scoped routes use `Authorization: update-token <token>` and are checked
   against the open row in `update_leases`.
3. Bodies may be gzip-compressed (`content-encoding: gzip`); `readJson` inflates
   before parsing and enforces a 90 MiB ceiling.
4. Errors are `{code, message}` so the CLI renders them instead of a generic
   failure.

## Update lifecycle

1. `POST .../begin-update` creates the update row (`running`) and a lease token.
   The response carries the update id, version, lease token and the current
   deployment (or a synthetic empty one).
2. `PATCH .../{kind}/{id}/checkpoint` writes the full `UntypedDeployment` to
   `staging/v1/<update>.json`.
3. `POST .../{kind}/{id}/events/batch` stores each batch as its own R2 object, so
   no read-modify-write is needed.
4. `POST .../{kind}/{id}/complete`:
   - success, non-preview, non-dry-run: copy staging to
     `versions/v1/<org>/<project>/<stack>/<version>.json`, then one D1 batch
     inserts `stack_versions`, moves `stacks.version`, finalizes the update row,
     and closes the lease.
   - preview or dry run: finalize the row and close the lease; no checkpoint.
   - failure: finalize as failed and keep staging for inspection.

Dry runs are recorded with `dry_run = 1`. `pulumi up` previews through the update
endpoints, so this flag decides whether `complete` requires a checkpoint.

## Leases

`update_leases` has a partial unique index on `(stack_id) WHERE closed_at IS NULL`,
so a second update cannot start while one is open. Expired leases are closed
lazily at the next `begin-update`/start call. Renewal extends expiry and returns
the same token to avoid racing in-flight requests.

## Data model (D1)

| Table            | Purpose                                                       |
| ---------------- | ------------------------------------------------------------- |
| `organizations`  | Org names, created by setup                                   |
| `tokens`         | `flare_` tokens: id, SHA-256 secret, role, org                |
| `stacks`         | Current version, tags, stack config, soft delete              |
| `stack_versions` | Immutable checkpoint pointer, size, SHA-256                   |
| `updates`        | Kind, status, result, version, dry-run, counters, staging key |
| `update_leases`  | One open lease per stack                                      |
| `stack_keys`     | Wrapped per-stack data key                                    |
| `webhooks`       | Org-scoped webhook endpoints, event filters, signing secrets  |
| `webhook_deliveries` | Pending webhook retries: payload, attempts, next attempt time |
| `cleanup_state`  | Saved cursor for the incremental orphan scan                  |
| `audit`          | Stack and update events                                       |

## R2 layout

```
staging/v1/<updateId>.json
versions/v1/<org>/<project>/<stack>/<version>.json
events/v1/<org>/<project>/<stack>/<updateId>/<timestamp>.json
```

Version objects are never modified. Events are separate objects so a long update
does not rewrite a growing log.

## Secrets

The stack's `secrets_providers` state is `service`, so the CLI calls
`/encrypt`, `/decrypt`, `/batch-encrypt` and `/batch-decrypt`. Each stack gets a
random 32-byte DEK, wrapped with AES-256-GCM under `ENCRYPTION_MASTER_KEY` using
the stack id as additional authenticated data. Ciphertexts are
`0x01 || iv(12) || AES-GCM(plaintext)` and are opaque to the CLI.

Rotating the master key rewraps every `stack_keys` row. Reads also rewrap a key
lazily when it is opened with the previous master key.

## Webhooks and cleanup

Admin-managed webhook rows match events by org, project, and stack scope.
Deliveries are queued in `webhook_deliveries` before an asynchronous send so a
failed attempt can be retried by cleanup with exponential backoff. Cleanup runs
daily and from `POST /api/v1/admin/cleanup`: it closes expired leases, removes
old audit rows and retained stack versions while keeping the head version,
retries due webhooks, and scans R2 `versions/v1/` objects incrementally using a
cursor saved in `cleanup_state`.

## Limits

- Worker request bodies are capped by `MAX_CHECKPOINT_BYTES` (default 90 MiB,
  clamped to 1-100 MiB), so very large stacks need delta checkpoints (not
  implemented) or a higher Cloudflare plan limit.
- D1 is the metadata bottleneck; shard by organization when update volume grows.
- No background executor means no `pulumi up` on the server: deployments will
  dispatch GitHub Actions rather than run the engine.
