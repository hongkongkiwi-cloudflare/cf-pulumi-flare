# cf-pulumi-flare agent guide

A Pulumi-compatible HTTP backend on Cloudflare Workers, D1 and R2. The stock
`pulumi` CLI is the client; compatibility is the product.

## Definition of done

Changes land on `main`. A branch or open PR is not finished. Report the merge
state, checks actually run, and anything untested.

## Commands

| Command                         | Use                                                       |
| ------------------------------- | --------------------------------------------------------- |
| `pnpm install`                  | Install all workspaces                                    |
| `pnpm dev`                      | Worker on `:8787` with local D1/R2                        |
| `pnpm --filter @flare/console dev` | Console on `:8788`                                     |
| `pnpm db:migrate:local`         | Apply migrations to local D1                              |
| `pnpm --filter @flare/api test` | Unit tests                                                |
| `pnpm typecheck`                | Strict TypeScript                                         |
| `pnpm lint`                     | Biome                                                     |
| `pnpm compat`                   | Real CLI against a fresh Worker (slow, downloads plugins) |

## Layout

- `packages/api/src/index.ts` — Hono app and error mapping.
- `packages/api/src/routes/` — `meta` (capabilities, health, setup), `user`,
  `stacks`, `updates`, `crypto`, `insights` (`/api/v1` reads), `automation`
  (dispatch, drift, `/api/v1`), `tokens`, `webhooks`, and `admin` (cleanup,
  key rotation).
- `packages/api/src/lib/` — auth, envelope crypto, R2 objects, gzip-aware body
  parsing, limits, ids, GitHub dispatch, webhooks, cleanup.
- `packages/api/src/store.ts` — D1 row types and wire mapping.
- `packages/api/migrations/` — ordered SQL, applied locally and remotely.
- `packages/api/test/` — Vitest unit tests.
- `apps/console/` — read-only operator UI (Hono server-rendered HTML, Basic auth).
- `scripts/compat/run.mjs` — end-to-end CLI harness.
- `examples/github-actions/` — update and PR-preview workflows.

## Invariants

- **One open lease per stack.** Enforced by a partial unique index on
  `update_leases(stack_id) WHERE closed_at IS NULL`. Close expired leases before
  inserting a new one, and never rotate the token on renewal without keeping the
  old one valid.
- **Checkpoint atomicity.** A successful update copies the staging object to the
  immutable version key before a single D1 batch moves the stack version, records
  the version row, and closes the lease.
- **Dry runs do not persist.** `pulumi up` previews through the update endpoints
  with `dryRun: true`; those updates must complete without a checkpoint and must
  not consume a version.
- **Secrets stay server-side.** Encrypt and decrypt through the stack's wrapped
  DEK. Never log plaintext or return it to an unauthorized caller.
- **Path kind is advisory.** The CLI sends preview updates under `/update/{id}`.
  Look updates up by id, not by the kind segment.

## Compatibility notes

Read `docs/protocol.md` before changing response shapes. The CLI decodes exact
structs: `BeginUpdateResponse`, `UpdateResults` (the status endpoint returns an
object, not a string), and `BatchDecryptResponse` (a map keyed by base64
ciphertext). Empty stack config must be omitted, not sent as `{}`.

Verify with `pnpm compat` against the pinned CLI, and add a note there when a new
CLI version changes a shape.

## Boundaries

- Do not add Cloudflare-specific assumptions to the wire layer; the API must stay
  CLI-compatible.
- Do not weaken auth to make a CLI call pass. Fix the shape or add a documented
  capability.
- Do not commit credentials, `.dev.vars`, state payloads, or real tokens.
