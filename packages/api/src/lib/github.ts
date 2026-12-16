export interface DispatchInputs {
  org: string;
  project: string;
  stack: string;
  command: string;
}

export interface DispatchTarget {
  repo: string;
  workflow: string;
  ref: string;
}

export const DEPLOY_COMMANDS = ['update', 'preview', 'refresh', 'destroy'] as const;
export type DeployCommand = (typeof DEPLOY_COMMANDS)[number];

export function isDeployCommand(value: unknown): value is DeployCommand {
  return typeof value === 'string' && (DEPLOY_COMMANDS as readonly string[]).includes(value);
}

export function buildDispatchRequest(
  target: DispatchTarget,
  inputs: DispatchInputs,
  apiBase = 'https://api.github.com',
): { url: string; body: string } {
  const base = apiBase.replace(/\/$/, '');
  return {
    url: `${base}/repos/${target.repo}/actions/workflows/${encodeURIComponent(
      target.workflow,
    )}/dispatches`,
    body: JSON.stringify({ ref: target.ref, inputs }),
  };
}

export interface DispatchOptions {
  apiBase?: string;
  fetchImpl?: typeof fetch;
}

export async function dispatchWorkflow(
  token: string,
  target: DispatchTarget,
  inputs: DispatchInputs,
  options: DispatchOptions = {},
): Promise<void> {
  const request = buildDispatchRequest(target, inputs, options.apiBase);
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(request.url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'content-type': 'application/json',
      'user-agent': 'cf-pulumi-flare',
    },
    body: request.body,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`GitHub dispatch failed: ${response.status} ${text.slice(0, 200)}`);
  }
}

export function normalizeRepo(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(value.trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

export function normalizeWorkflow(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const name = value.trim();
  if (!/^[A-Za-z0-9_.-]+\.ya?ml$/.test(name)) {
    return null;
  }
  return name;
}
