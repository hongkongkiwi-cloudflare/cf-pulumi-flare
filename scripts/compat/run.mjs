#!/usr/bin/env node
// End-to-end compatibility check: real pulumi CLI against a local Worker.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const apiDir = join(root, 'packages/api');
const tmp = join(root, '.compat-tmp');
const projectDir = join(tmp, 'project');
const pulumiHome = join(tmp, 'pulumi-home');
const persistTo = join(tmp, 'state');
const port = Number(process.env.FLARE_COMPAT_PORT ?? 8899);
const baseUrl = `http://127.0.0.1:${port}`;
const githubPort = Number(process.env.FLARE_COMPAT_GITHUB_PORT ?? 8898);
const githubUrl = `http://127.0.0.1:${githubPort}`;

const log = (message) => console.log(`\n[compat] ${message}`);

function fail(message) {
  console.error(`\n[compat] FAILED: ${message}`);
  process.exitCode = 1;
}

function ensureDevVars() {
  const path = join(apiDir, '.dev.vars');
  if (existsSync(path)) {
    return;
  }
  const random = () => spawnSync('openssl', ['rand', '-base64', '32']).stdout.toString().trim();
  writeFileSync(
    path,
    `BOOTSTRAP_TOKEN=${random()}\nENCRYPTION_MASTER_KEY=${random()}\nAPI_VERSION=0.1.0\n`,
  );
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: 'pipe',
    encoding: 'utf8',
    cwd: options.cwd ?? root,
    env: { ...process.env, ...options.env },
  });
  if (result.status !== 0) {
    fail(`${command} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout ?? '';
}

async function waitForHealth(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) {
        return;
      }
    } catch {
      // not up yet
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
  }
  throw new Error('Worker did not become healthy');
}

async function api(token, method, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `token ${token}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

function check(condition, message) {
  if (!condition) {
    fail(message);
    throw new Error(message);
  }
}

async function main() {
  ensureDevVars();
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(pulumiHome, { recursive: true });

  writeFileSync(
    join(projectDir, 'Pulumi.yaml'),
    ['name: flare-compat', 'runtime: yaml', 'description: empty program', ''].join('\n'),
  );

  const githubRequests = [];
  const githubStub = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      githubRequests.push({ method: request.method, url: request.url, body });
      response.writeHead(204);
      response.end();
    });
  });
  await new Promise((resolveListen) => githubStub.listen(githubPort, '127.0.0.1', resolveListen));

  log('apply migrations');
  run('pnpm', [
    '--filter',
    '@flare/api',
    'exec',
    'wrangler',
    'd1',
    'migrations',
    'apply',
    'cf-pulumi-flare',
    '--local',
    '--persist-to',
    persistTo,
  ]);

  log(`start wrangler dev on ${port}`);
  const server = spawn(
    'pnpm',
    [
      '--filter',
      '@flare/api',
      'exec',
      'wrangler',
      'dev',
      '--local',
      '--port',
      String(port),
      '--persist-to',
      persistTo,
      '--var',
      `GITHUB_API_URL:${githubUrl}`,
      '--var',
      'GITHUB_TOKEN:compat-token',
      '--var',
      'GITHUB_REPO:compat/infra',
      '--var',
      'GITHUB_WORKFLOW:pulumi.yml',
    ],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: process.env },
  );

  let serverLog = '';
  const collect = (chunk) => {
    serverLog += chunk.toString();
    if (process.env.FLARE_COMPAT_VERBOSE) {
      process.stderr.write(chunk);
    }
  };
  server.stdout.on('data', collect);
  server.stderr.on('data', collect);

  try {
    await waitForHealth();

    const envFile = readFileSync(join(apiDir, '.dev.vars'), 'utf8');
    const bootstrap = /^BOOTSTRAP_TOKEN=(.*)$/m.exec(envFile)?.[1]?.trim();
    if (!bootstrap) {
      throw new Error('BOOTSTRAP_TOKEN missing from packages/api/.dev.vars');
    }

    const setup = await fetch(`${baseUrl}/api/setup`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bootstrap}`, 'content-type': 'application/json' },
      body: JSON.stringify({ org: 'compat', login: 'compat', tokenName: 'compat' }),
    });
    if (!setup.ok) {
      throw new Error(`setup failed: ${setup.status} ${await setup.text()}`);
    }
    const { token } = await setup.json();

    const env = {
      PULUMI_HOME: pulumiHome,
      PULUMI_ACCESS_TOKEN: token,
      PULUMI_BACKEND_URL: baseUrl,
      PULUMI_SKIP_UPDATE_CHECK: 'true',
      PULUMI_AUTOMATION_API_SKIP_VERSION_CHECK: 'true',
    };
    const pulumi = (args) => run('pulumi', args, { cwd: projectDir, env });

    log('login');
    pulumi(['login', baseUrl]);
    if (!pulumi(['whoami']).includes('compat')) {
      fail('whoami did not report the token owner');
    }

    log('stack init');
    pulumi(['stack', 'init', 'compat/flare-compat/prod']);

    log('up');
    const up = pulumi(['up', '--yes']);
    if (!/Resources:|no changes|created/.test(up)) {
      fail(`unexpected up output:\n${up}`);
    }

    log('preview');
    if (!/unchanged/.test(pulumi(['preview']))) {
      fail('preview did not report unchanged resources');
    }

    log('secret config');
    pulumi(['config', 'set', '--secret', 'apiKey', 's3cr3t']);
    if (!/s3cr3t/.test(pulumi(['config', 'get', 'apiKey']))) {
      fail('secret config round-trip failed');
    }

    log('export/import');
    const exported = join(tmp, 'export.json');
    writeFileSync(exported, pulumi(['stack', 'export']));
    pulumi(['stack', 'import', '--file', exported]);

    log('history');
    const history = pulumi(['stack', 'history', '--page-size', '5']);
    if (!/succeeded/.test(history)) {
      fail(`history did not show a successful update:\n${history}`);
    }

    log('dispatch');
    const dispatched = await api(token, 'POST', '/api/v1/stacks/compat/flare-compat/prod/dispatch', {
      command: 'update',
    });
    check(dispatched.status === 200, `dispatch failed: ${dispatched.status} ${dispatched.text}`);
    check(githubRequests.length === 1, `expected 1 GitHub request, got ${githubRequests.length}`);
    const firstDispatch = JSON.parse(githubRequests[0].body);
    check(
      githubRequests[0].url === '/repos/compat/infra/actions/workflows/pulumi.yml/dispatches',
      `unexpected GitHub path: ${githubRequests[0].url}`,
    );
    check(
      firstDispatch.inputs.org === 'compat' &&
        firstDispatch.inputs.project === 'flare-compat' &&
        firstDispatch.inputs.stack === 'prod' &&
        firstDispatch.inputs.command === 'update',
      `unexpected dispatch inputs: ${githubRequests[0].body}`,
    );

    log('drift scan');
    const automation = await api(
      token,
      'PATCH',
      '/api/v1/stacks/compat/flare-compat/prod/automation',
      { driftEnabled: true },
    );
    check(automation.status === 200, `automation update failed: ${automation.text}`);

    const scan = await api(token, 'POST', '/api/v1/drift/scan');
    check(scan.status === 200 && scan.json.dispatched === 1, `scan failed: ${scan.text}`);
    check(githubRequests.length === 2, `expected 2 GitHub requests, got ${githubRequests.length}`);
    check(
      JSON.parse(githubRequests[1].body).inputs.command === 'preview',
      'drift scan did not dispatch a preview',
    );

    const rescan = await api(token, 'POST', '/api/v1/drift/scan');
    check(
      rescan.status === 200 && rescan.json.dispatched === 0 && rescan.json.skipped === 1,
      `expected the recent dispatch to be skipped: ${rescan.text}`,
    );

    const drift = await api(token, 'POST', '/api/v1/stacks/compat/flare-compat/prod/drift', {
      status: 'clean',
      summary: 'compat run',
    });
    check(drift.status === 200, `drift report failed: ${drift.text}`);
    const after = await api(token, 'GET', '/api/v1/stacks/compat/flare-compat/prod/automation');
    check(
      after.status === 200 &&
        after.json.automation.driftStatus === 'clean' &&
        after.json.automation.driftEnabled === true,
      `automation state wrong: ${after.text}`,
    );

    log('read models');
    const overview = await api(token, 'GET', '/api/v1/overview');
    check(overview.status === 200 && overview.json.stacks === 1, `overview wrong: ${overview.text}`);

    log('destroy');
    pulumi(['destroy', '--yes']);

    log('stack rm');
    pulumi(['stack', 'rm', '--yes']);

    log('ok');
  } catch (error) {
    fail(`${error.message}\n--- worker log (tail) ---\n${serverLog.slice(-4000)}`);
  } finally {
    server.kill('SIGTERM');
    githubStub.close();
  }
}

await main();
