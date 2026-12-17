# Protocol notes

Notes from implementing the Pulumi Cloud HTTP API against the open-source CLI
client (`pkg/backend/httpstate/client` and `sdk/go/common/apitype`, Apache-2.0).
These are the behaviours that cost time to discover; check them before changing
shapes.

## Negotiation

`GET /api/capabilities` returns `{capabilities: [{capability, version}]}`.
Advertise only `begin-update`. Delta checkpoints, journaling, batch-encrypt and
stack outputs are capability-gated; omitting them keeps the CLI on the legacy,
simpler paths. With an empty list the CLI still calls `/api/stacks/.../begin-update`
only if that capability is present, so leave `ENABLE_BEGIN_UPDATE=0` to exercise
the legacy create/start path.

The CLI sends `Accept: application/vnd.pulumi+9` and gzips checkpoint, event and
batch-encrypt bodies (`content-encoding: gzip`).

## Endpoints used by the supported commands

| Method | Path                                                                   | Notes                                                                    |
| ------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| GET    | `/api/user`                                                            | Must return `githubLogin` and `organizations[]`; empty login is rejected |
| GET    | `/api/user/stacks`                                                     | `{stacks: [...]}`; `lastUpdate` is epoch **seconds**                     |
| GET    | `/api/stacks/{org}`                                                    | `{stacks: [...]}`                                                        |
| POST   | `/api/stacks/{org}/{project}`                                          | `{stackName, tags?, state?, config?}` → `{}`                             |
| GET    | `/api/stacks/{org}/{project}/{stack}`                                  | `Stack`; omit `config` when empty                                        |
| DELETE | `/api/stacks/.../{stack}`                                              | Soft delete                                                              |
| PATCH  | `/api/stacks/.../tags`                                                 | Replaces tags                                                            |
| PUT    | `/api/stacks/.../config`                                               | `StackConfig` (environment/secrets provider)                             |
| POST   | `/api/stacks/.../begin-update`                                         | `{updateKind, program, startUpdateRequest}`                              |
| POST   | `/api/stacks/.../{update,preview,refresh,destroy}`                     | Legacy create → `{updateID}`                                             |
| POST   | `/api/stacks/.../{kind}/{id}`                                          | Legacy start → `{version, token, tokenExpiration}`                       |
| PATCH  | `/api/stacks/.../{kind}/{id}/checkpoint`                               | Full `UntypedDeployment`                                                 |
| PATCH  | `/api/stacks/.../{kind}/{id}/checkpointverbatim`                       | Same, indentation preserved                                              |
| POST   | `/api/stacks/.../{kind}/{id}/events/batch`                             | `{events: []}`                                                           |
| POST   | `/api/stacks/.../{kind}/{id}/renew_lease`                              | `{duration}` → `{token, tokenExpiration}`                                |
| POST   | `/api/stacks/.../{kind}/{id}/complete`                                 | `{status, outputs?, secretsProviders?}`                                  |
| GET    | `/api/stacks/.../{kind}/{id}`                                          | **Returns `UpdateResults`, not a status string**                         |
| GET    | `/api/stacks/.../export[/{version}]`                                   | `UntypedDeployment`                                                      |
| POST   | `/api/stacks/.../import`                                               | `{updateId}`; the CLI then polls the status endpoint                     |
| GET    | `/api/stacks/.../updates[/latest]/{version}`                           | History                                                                  |
| POST   | `/api/stacks/.../encrypt`, `decrypt`, `batch-encrypt`, `batch-decrypt` | Service secrets                                                          |

## Shape traps

- **Flattened begins.** `BeginUpdateResponse` embeds `StartUpdateResponse` and
  `UpdateProgramResponse`, so `updateID`, `version`, `token`, `tokenExpiration`
  and `deployment` are top-level keys.
- **Empty snapshot integrity.** `manifest.magic` must equal
  `sha256(manifest.version)`; both empty is valid. A hardcoded `"pulumi-v3"`
  trips the CLI's snapshot integrity check.
- **Empty config.** A `Stack` with `config: {}` makes `ConfigLocation.IsRemote`
  true and the CLI opens an ESC environment; omit the field when there is no
  remote config.
- **`up` previews as an update.** `pulumi up` sends `updateKind: "update"` with
  `program.options.dryRun: true`, then completes without a checkpoint. Persist
  only when `dryRun` is false.
- **Preview updates are addressed as updates.** After a preview begins, the CLI
  calls `/update/{id}/events/batch` even though the stored kind is `preview`.
  Resolve updates by id; do not compare the path kind.
- **Batch decrypt is a map.** `BatchDecryptResponse.plaintexts` is
  `{ "<base64 ciphertext>": "<base64 plaintext>" }`, while batch encrypt returns
  an ordered array.
- **Timestamps are seconds.** `UpdateInfo.startTime/endTime` and
  `StackSummary.lastUpdate` are Unix seconds; milliseconds render as "a long
  while from now".
- **Lease renewal.** Returning a rotated token races with in-flight checkpoint
  calls. Return the presented token and extend expiry.
- **Update tokens.** Header format is `Authorization: update-token <token>`;
  access tokens use `Authorization: token <token>`.

## Status values

- Update status: `not started`, `requested`, `running`, `failed`, `succeeded`,
  `cancelled`, `awaiting`.
- Update result in history: `not-started`, `in-progress`, `succeeded`, `failed`,
  `awaiting`.
- Capability name for the combined endpoint: `begin-update`.

## Webhooks and cleanup

Admin-managed webhooks receive asynchronous JSON events for stack, update,
dispatch, and drift actions. Failed deliveries are queued in D1 and retried by
cleanup with exponential backoff, keeping the delivery ID and body while signing
with a fresh timestamp. Cleanup also expires leases, prunes old audit rows and
retained stack versions, and scans R2 version objects incrementally.

## Verification

`pnpm compat` exercises this surface with a real CLI, including signed webhook
delivery, retry after a simulated failure, cleanup with version retention, and
the automation endpoints. When a CLI version changes a shape, add a note here and
a step to the harness.
