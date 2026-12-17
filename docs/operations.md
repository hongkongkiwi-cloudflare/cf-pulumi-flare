# Operations

Everything lives in one D1 database (`cf-pulumi-flare`) and one R2 bucket
(`cf-pulumi-flare-state`). Both are declared in `packages/api/wrangler.jsonc`.

## Backup

Run on a schedule or before risky changes.

```sh
mkdir -p backup

# D1: schema, rows and d1_migrations bookkeeping
cd packages/api
pnpm exec wrangler d1 export cf-pulumi-flare --remote --output ../../backup/d1.sql

# R2: every checkpoint and event object
export AWS_ACCESS_KEY_ID=<r2 access key>
export AWS_SECRET_ACCESS_KEY=<r2 secret key>
aws s3 sync s3://cf-pulumi-flare-state ../../backup/r2 \
  --endpoint-url "https://<account-id>.r2.cloudflarestorage.com"
```

The D1 export includes schema, data and the `d1_migrations` rows. R2 objects are
either immutable version checkpoints (`versions/`), event batches (`events/`) or
transient staging (`staging/`); back up the whole bucket so the `stack_versions`
rows in D1 always have matching keys.

Keep these secrets in the same backup set (password manager, not git):

- `ENCRYPTION_MASTER_KEY` — without it every stack's config secrets and service
  ciphertexts are unrecoverable, even with a complete D1/R2 backup.
- `BOOTSTRAP_TOKEN` — optional; rotate it before re-bootstrapping.
- `GITHUB_TOKEN` — only if you use dispatch and drift.
- Webhook signing secrets live in D1 and are covered by the D1 export.

## Restore

1. Create fresh resources and update IDs in `wrangler.jsonc`:
   ```sh
   wrangler d1 create cf-pulumi-flare
   wrangler r2 bucket create cf-pulumi-flare-state
   ```
2. Set secrets on the API Worker with the **same** `ENCRYPTION_MASTER_KEY`:
   ```sh
   wrangler secret put ENCRYPTION_MASTER_KEY
   wrangler secret put BOOTSTRAP_TOKEN
   ```
3. Import D1 into the empty database:
   ```sh
   wrangler d1 execute cf-pulumi-flare --remote --file backup/d1.sql
   ```
   The export carries schema and migration rows; do not run
   `d1 migrations apply` first or inserts will collide.
4. Restore R2 with the same sync command in reverse (`s3 sync ./backup/r2
   s3://cf-pulumi-flare-state ...`).
5. `pnpm --filter @flare/api deploy`, then check `GET /health` and sign in to
   the console. Access tokens are hashed in D1, so no tokens need re-issuing;
   update `PULUMI_BACKEND_URL` and `PULUMI_ACCESS_TOKEN` in CI only if the URL or
   token changed.

## Recovery

- **Lost the admin token.** Set a new `BOOTSTRAP_TOKEN`, `POST /api/setup` with a
  new `login` and `role: "admin"` to mint an admin token, then delete the
  bootstrap secret again.
- **Locked out of the console.** It stores no state: reset `CONSOLE_PASSWORD`
  (or `CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD`).
- **Stuck lease.** A lease expires after 30 minutes regardless of process death;
  the next `begin-update` closes an expired lease. To clear one immediately:
  ```sh
  wrangler d1 execute cf-pulumi-flare --remote \
    --command "UPDATE update_leases SET closed_at = datetime('now') WHERE closed_at IS NULL"
  ```
  Prefer waiting for the CLI to finish; force-closing while an update is active
  lets two updates race.
- **Orphaned staging objects.** Failed or interrupted updates leave
  `staging/v1/<update>.json`. They are inert; any R2 lifecycle rule you add
  under that prefix is safe. Cleanup scans `versions/v1/` for unreferenced
  checkpoint objects and removes them after `ORPHAN_GRACE_SECONDS`.
- **Old versions and audit rows.** Cleanup runs daily at 03:07 UTC. Set
  `AUDIT_RETENTION_DAYS`, `VERSION_RETENTION_DAYS`, or
  `VERSION_RETENTION_MAX_VERSIONS` before relying on retention; all disabled
  retention keeps data. Run `POST /api/v1/admin/cleanup` to apply it now.

## Master key rotation

See the Security section of the README. The short version: set
`ENCRYPTION_MASTER_KEY_PREVIOUS` to the old key, set `ENCRYPTION_MASTER_KEY` to
the new one, call `POST /api/v1/admin/rotate-key` with an admin token, then
delete the previous secret.

## Deployment checks

```sh
pnpm run typecheck && pnpm run lint && pnpm run test
pnpm compat
```

CI runs the same plus the compat harness against a fresh local Worker.
