# Automation

The API can dispatch GitHub Actions workflows, which is how deployment and drift
checks run without executing any infrastructure tooling inside a Worker. Workers
cannot spawn the Pulumi CLI; a workflow runner does that, and the backend owns
state, leases and secrets.

## One-time setup

On the API Worker:

```sh
cd packages/api
pnpm exec wrangler secret put GITHUB_TOKEN      # fine-grained PAT: Actions write on the IaC repo
# optional defaults, otherwise set them per stack:
# GITHUB_REPO=acme/infra  GITHUB_WORKFLOW=pulumi.yml  GITHUB_REF=main
```

The IaC repository needs the workflow from
[examples/github-actions/pulumi.yml](../examples/github-actions/pulumi.yml) plus:

- `PULUMI_ACCESS_TOKEN` — a write token created with `POST /api/setup` or a
  dedicated stack token
- `PULUMI_BACKEND_URL` — this backend's public URL

## Deploy from the API

```sh
curl -X POST "$FLARE/api/v1/stacks/acme/app/prod/dispatch" \
  -H "Authorization: token $FLARE_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"command":"update"}'
```

`command` is one of `update`, `preview`, `refresh`, `destroy`. The API records
each dispatch in `dispatches` and refuses to dispatch while a lease is open, so
two runners cannot update the same stack simultaneously.

Configure per-stack overrides:

```sh
curl -X PATCH "$FLARE/api/v1/stacks/acme/app/prod/automation" \
  -H "Authorization: token $FLARE_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"repo":"acme/infra","workflow":"pulumi.yml","driftEnabled":true}'
```

## Drift

With `driftEnabled`, the Worker's cron (every 15 minutes) dispatches a `preview`
run for stacks that have no open lease and no dispatch in the last ten minutes,
oldest-checked first, at most 20 per tick. A separate daily cron at 03:07 UTC
runs cleanup. Trigger a scan manually:

```sh
curl -X POST "$FLARE/api/v1/drift/scan" -H "Authorization: token $FLARE_TOKEN"
```

The workflow runs `pulumi preview --expect-no-changes`, then reports:

```json
{"status":"drift","summary":"..."}
```

to `POST /api/v1/stacks/{org}/{project}/{stack}/drift`. The console shows the
last status per stack. Drift reports and dispatches also emit webhook events.
Drift is only as good as the workflow's exit-code interpretation;
`--expect-no-changes` fails on any diff.

## Pull request previews

[examples/github-actions/pr-preview.yml](../examples/github-actions/pr-preview.yml)
runs on `pull_request`, previews the stack, and posts the diff as a PR comment
with `gh`. No GitHub App is required: the repository's own workflow token has
`pull-requests: write`. The backend only serves state to the run.

Previews take the stack's lease, so they serialize with updates. That is
intentional: a preview reads a consistent checkpoint.

## What is deliberately missing

- No built-in runner. Use GitHub Actions (or any CI) with the CLI.
- No approval gates. Use GitHub Environments and required reviewers.
- No policy enforcement server-side. Run Crossguard in the workflow.
- No ESC. Put environment secrets in GitHub Actions secrets for now.

## Cost and policy in the workflow

Neither needs backend support; both are CLI steps in the same job:

```yaml
- name: Policy check
  run: pulumi preview --policy-pack ./policies --diff

- name: Cost estimate
  if: env.INFRACOST_API_KEY != ''
  run: |
    pulumi preview --json > plan.json
    curl -sS -X POST https://pricing.api.infracost.io/breakdown \
      -H "X-Api-Key: $INFRACOST_API_KEY" \
      -F "planFile=@plan.json" > breakdown.json
```

A policy failure exits non-zero and stops the job before `pulumi up`, which is the
same gate Pulumi Cloud enforces server-side.

