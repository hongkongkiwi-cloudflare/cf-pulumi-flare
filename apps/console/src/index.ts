import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { getAccessJwks, verifyAccessJwt } from './access';
import { escapeHtml, layout, statusBadge } from './render';

interface Env {
  FLARE_API_URL: string;
  FLARE_TOKEN: string;
  CONSOLE_USER?: string;
  CONSOLE_PASSWORD?: string;
  CONSOLE_DEV_OPEN?: string;
  /** When both are set, only a valid Cloudflare Access assertion is accepted. */
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
}

const app = new Hono<{ Bindings: Env }>();

class ConsoleError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

app.get('/health', (c) => c.json({ ok: true }));

app.use('*', async (c, next) => {
  if (c.req.path === '/health') {
    await next();
    return;
  }

  const teamDomain = c.env.CF_ACCESS_TEAM_DOMAIN?.trim();
  const audience = c.env.CF_ACCESS_AUD?.trim();
  if (teamDomain || audience) {
    if (!teamDomain || !audience) {
      return c.text('Console Access configuration is incomplete.', 503);
    }
    const assertion = c.req.header('cf-access-jwt-assertion');
    if (!assertion) {
      return c.text('Cloudflare Access required', 403);
    }
    try {
      const jwks = await getAccessJwks(teamDomain);
      if (await verifyAccessJwt(assertion, { aud: audience, jwks })) {
        await next();
        return;
      }
    } catch {
      // fall through to deny
    }
    return c.text('Cloudflare Access denied', 403);
  }

  const password = c.env.CONSOLE_PASSWORD;
  if (!password) {
    if (c.env.CONSOLE_DEV_OPEN === '1') {
      await next();
      return;
    }
    return c.text('Console is not configured: set CONSOLE_PASSWORD.', 503);
  }

  const header = c.req.header('authorization') ?? '';
  const match = /^Basic\s+(.+)$/i.exec(header);
  if (match?.[1]) {
    let decoded = '';
    try {
      decoded = atob(match[1]);
    } catch {
      decoded = '';
    }
    const separator = decoded.indexOf(':');
    const user = separator === -1 ? decoded : decoded.slice(0, separator);
    const pass = separator === -1 ? '' : decoded.slice(separator + 1);
    const expectedUser = c.env.CONSOLE_USER ?? 'admin';
    if (timingSafeEqual(user, expectedUser) && timingSafeEqual(pass, password)) {
      await next();
      return;
    }
  }

  c.header('WWW-Authenticate', 'Basic realm="flare", charset="UTF-8"');
  return c.text('Authentication required', 401);
});

async function api<T>(c: { env: Env }, path: string): Promise<T> {
  const base = c.env.FLARE_API_URL.replace(/\/$/, '');
  const response = await fetch(`${base}${path}`, {
    headers: {
      authorization: `token ${c.env.FLARE_TOKEN}`,
      accept: 'application/json',
    },
  });
  if (!response.ok) {
    let message = response.statusText;
    try {
      const body = (await response.json()) as { message?: string };
      message = body.message ?? message;
    } catch {
      // keep status text
    }
    throw new ConsoleError(response.status, message);
  }
  return (await response.json()) as T;
}

interface Overview {
  org: string;
  login: string;
  stacks: number;
  updates: number;
  failedUpdates: number;
  activeUpdates: number;
}

interface StackSummary {
  id: string;
  orgName: string;
  projectName: string;
  stackName: string;
  lastUpdate?: number;
  resourceCount?: number;
  last?: { status: string; kind: string; result: string | null; version: number | null } | null;
  drift?: { status: string; checkedAt: string | null; summary: string | null } | null;
}

interface StackDetail {
  stack: {
    orgName: string;
    projectName: string;
    stackName: string;
    version: number;
    tags: Record<string, string>;
  };
  updates: Array<{
    kind: string;
    result: string;
    status?: string;
    version: number;
    startTime: number;
    endTime: number;
    message: string;
    resourceCount: number;
    id?: string;
  }>;
  latest: { resources: Array<{ urn: string; type: string; id: string }>; count: number };
}

interface UpdateDetail {
  update: {
    kind: string;
    result: string;
    version: number;
    startTime: number;
    endTime: number;
    message: string;
    resourceCount: number;
  };
  status: string;
  dryRun: boolean;
  actor: string;
  stack: { org: string; project: string; stack: string };
  events: Array<Record<string, unknown>>;
}

interface AuditResponse {
  entries: Array<{
    id: string;
    actor: string;
    action: string;
    subject: string;
    detail: Record<string, unknown>;
    createdAt: string;
  }>;
}

function formatTime(seconds: number): string {
  if (!seconds) {
    return '—';
  }
  return new Date(seconds * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

function stackLink(org: string, project: string, stack: string): string {
  return `/stacks/${encodeURIComponent(org)}/${encodeURIComponent(project)}/${encodeURIComponent(stack)}`;
}

app.get('/', async (c) => {
  const [overview, list] = await Promise.all([
    api<Overview>(c, '/api/v1/overview'),
    api<{ stacks: StackSummary[] }>(c, '/api/v1/stacks'),
  ]);

  const cards = [
    ['Stacks', overview.stacks],
    ['Updates', overview.updates],
    ['Failed updates', overview.failedUpdates],
    ['Active leases', overview.activeUpdates],
  ]
    .map(
      ([label, value]) =>
        `<div class="card"><div class="muted">${escapeHtml(String(label))}</div><div class="big">${escapeHtml(String(value))}</div></div>`,
    )
    .join('');

  const rows = list.stacks
    .map(
      (stack) => `<tr>
        <td><a href="${stackLink(stack.orgName, stack.projectName, stack.stackName)}">${escapeHtml(
          `${stack.projectName}/${stack.stackName}`,
        )}</a></td>
        <td>${stack.last ? statusBadge(stack.last.result ?? stack.last.status) : '<span class="muted">none</span>'}</td>
        <td>${stack.drift ? statusBadge(stack.drift.status) : '<span class="muted">—</span>'}</td>
        <td>${escapeHtml(stack.last ? `${stack.last.kind} v${stack.last.version ?? '?'}` : '—')}</td>
        <td>${escapeHtml(stack.lastUpdate ? formatTime(Math.floor(stack.lastUpdate / 1000)) : '—')}</td>
        <td>${escapeHtml(String(stack.resourceCount ?? '—'))}</td>
      </tr>`,
    )
    .join('');

  return c.html(
    layout(
      'Overview',
      `${c.env.CONSOLE_USER ?? 'admin'} @ ${overview.org}`,
      `<div class="cards">${cards}</div>
       <h2>Stacks</h2>
       <table><thead><tr><th>Stack</th><th>Last result</th><th>Drift</th><th>Update</th><th>Started</th><th>Resources</th></tr></thead>
       <tbody>${rows || '<tr><td colspan="6" class="muted">No stacks yet.</td></tr>'}</tbody></table>`,
    ),
  );
});

app.get('/stacks/:org/:project/:stack', async (c) => {
  const { org, project, stack } = c.req.param() as Record<string, string>;
  const detail = await api<StackDetail>(
    c,
    `/api/v1/stacks/${encodeURIComponent(org as string)}/${encodeURIComponent(project as string)}/${encodeURIComponent(stack as string)}`,
  );

  const updates = detail.updates
    .map((update) => {
      const id = (update as { id?: string }).id;
      const href = id ? `/updates/${encodeURIComponent(id)}` : '#';
      return `<tr>
        <td>${escapeHtml(update.kind)}</td>
        <td><a href="${href}">v${escapeHtml(String(update.version ?? '?'))}</a></td>
        <td>${statusBadge(update.result)}</td>
        <td>${escapeHtml(formatTime(update.startTime))}</td>
        <td>${escapeHtml(update.message || '—')}</td>
        <td>${escapeHtml(String(update.resourceCount ?? 0))}</td>
      </tr>`;
    })
    .join('');

  const resources = detail.latest.resources
    .map(
      (resource) =>
        `<tr><td class="mono">${escapeHtml(resource.type)}</td><td class="mono small">${escapeHtml(
          resource.urn,
        )}</td><td class="mono small">${escapeHtml(resource.id || '—')}</td></tr>`,
    )
    .join('');

  const tags = Object.entries(detail.stack.tags)
    .map(
      ([key, value]) =>
        `<tr><td class="mono">${escapeHtml(key)}</td><td>${escapeHtml(value)}</td></tr>`,
    )
    .join('');

  return c.html(
    layout(
      `${detail.stack.projectName}/${detail.stack.stackName}`,
      'Stack detail',
      `<p><a href="/">← overview</a></p>
       <h1>${escapeHtml(detail.stack.projectName)} / ${escapeHtml(detail.stack.stackName)}</h1>
       <p class="muted">org ${escapeHtml(detail.stack.orgName)} · version ${escapeHtml(String(detail.stack.version))} · ${escapeHtml(String(detail.latest.count))} resources</p>
       <h2>Updates</h2>
       <table><thead><tr><th>Kind</th><th>Version</th><th>Result</th><th>Started</th><th>Message</th><th>Resources</th></tr></thead><tbody>
       ${updates || '<tr><td colspan="6" class="muted">No updates yet.</td></tr>'}
       </tbody></table>
       <h2>Resources (latest checkpoint)</h2>
       <table><thead><tr><th>Type</th><th>URN</th><th>ID</th></tr></thead><tbody>
       ${resources || '<tr><td colspan="3" class="muted">No resources.</td></tr>'}
       </tbody></table>
       <h2>Tags</h2>
       <table><tbody>${tags || '<tr><td class="muted">No tags.</td></tr>'}</tbody></table>`,
    ),
  );
});

app.get('/updates/:id', async (c) => {
  const detail = await api<UpdateDetail>(
    c,
    `/api/v1/updates/${encodeURIComponent(c.req.param('id'))}`,
  );
  const events = detail.events
    .map((event) => {
      const kind = String(event.kind ?? '');
      const message = String((event as { message?: string }).message ?? '');
      const summary = message || JSON.stringify(event).slice(0, 240);
      return `<li><span class="mono">${escapeHtml(kind)}</span> ${escapeHtml(summary)}</li>`;
    })
    .join('');

  return c.html(
    layout(
      'Update',
      'Update detail',
      `<p><a href="${stackLink(detail.stack.org, detail.stack.project, detail.stack.stack)}">← ${escapeHtml(
        `${detail.stack.project}/${detail.stack.stack}`,
      )}</a></p>
       <h1>${escapeHtml(detail.update.kind)} v${escapeHtml(String(detail.update.version))}</h1>
       <p>${statusBadge(detail.update.result)} · ${escapeHtml(detail.status)}${detail.dryRun ? ' · dry run' : ''} · by ${escapeHtml(detail.actor || 'unknown')}</p>
       <p class="muted">${escapeHtml(formatTime(detail.update.startTime))} → ${escapeHtml(formatTime(detail.update.endTime))}</p>
       <h2>Events (${detail.events.length})</h2>
       <ul class="events">${events || '<li class="muted">No events stored.</li>'}</ul>`,
    ),
  );
});

app.get('/audit', async (c) => {
  const audit = await api<AuditResponse>(c, '/api/v1/audit');
  const rows = audit.entries
    .map(
      (entry) => `<tr>
        <td>${escapeHtml(entry.createdAt)}</td>
        <td>${escapeHtml(entry.actor)}</td>
        <td class="mono">${escapeHtml(entry.action)}</td>
        <td class="mono small">${escapeHtml(entry.subject)}</td>
      </tr>`,
    )
    .join('');

  return c.html(
    layout(
      'Audit',
      'Audit log',
      `<p><a href="/">← overview</a></p>
       <h1>Audit</h1>
       <table><thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Subject</th></tr></thead><tbody>
       ${rows || '<tr><td colspan="4" class="muted">No entries.</td></tr>'}
       </tbody></table>`,
    ),
  );
});

app.onError((error, c) => {
  const status = error instanceof ConsoleError ? error.status : 500;
  const message = error instanceof ConsoleError ? error.message : 'Unable to reach the API.';
  return c.html(
    layout('Error', 'Error', `<h1>${status}</h1><p>${escapeHtml(message)}</p>`),
    status as ContentfulStatusCode,
  );
});

export default app;
export { timingSafeEqual };
