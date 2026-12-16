import { describe, expect, it } from 'vitest';
import {
  buildDispatchRequest,
  isDeployCommand,
  normalizeRepo,
  normalizeWorkflow,
} from '../src/lib/github';

describe('dispatch commands', () => {
  it('accepts only the four CLI operations', () => {
    for (const command of ['update', 'preview', 'refresh', 'destroy']) {
      expect(isDeployCommand(command)).toBe(true);
    }
    for (const value of ['import', 'up', '', null, 7]) {
      expect(isDeployCommand(value)).toBe(false);
    }
  });
});

describe('buildDispatchRequest', () => {
  it('targets the workflow dispatch endpoint with inputs', () => {
    const request = buildDispatchRequest(
      { repo: 'acme/infra', workflow: 'pulumi.yml', ref: 'main' },
      { org: 'acme', project: 'app', stack: 'prod', command: 'update' },
    );
    expect(request.url).toBe(
      'https://api.github.com/repos/acme/infra/actions/workflows/pulumi.yml/dispatches',
    );
    expect(JSON.parse(request.body)).toEqual({
      ref: 'main',
      inputs: { org: 'acme', project: 'app', stack: 'prod', command: 'update' },
    });
  });

  it('encodes workflow names with path separators', () => {
    const request = buildDispatchRequest(
      { repo: 'acme/infra', workflow: '.github/workflows/pulumi.yml', ref: 'trunk' },
      { org: 'acme', project: 'app', stack: 'prod', command: 'preview' },
    );
    expect(request.url).toContain('.github%2Fworkflows%2Fpulumi.yml');
  });

  it('honours a custom API base for tests and GitHub Enterprise', () => {
    const request = buildDispatchRequest(
      { repo: 'acme/infra', workflow: 'pulumi.yml', ref: 'main' },
      { org: 'acme', project: 'app', stack: 'prod', command: 'update' },
      'http://127.0.0.1:9999/',
    );
    expect(request.url).toBe(
      'http://127.0.0.1:9999/repos/acme/infra/actions/workflows/pulumi.yml/dispatches',
    );
  });
});

describe('validation', () => {
  it('normalizes repositories', () => {
    expect(normalizeRepo('acme/infra')).toBe('acme/infra');
    expect(normalizeRepo(' acme/infra ')).toBe('acme/infra');
    expect(normalizeRepo('https://github.com/acme/infra')).toBeNull();
    expect(normalizeRepo('acme')).toBeNull();
  });

  it('normalizes workflow file names', () => {
    expect(normalizeWorkflow('pulumi.yml')).toBe('pulumi.yml');
    expect(normalizeWorkflow('deploy.yaml')).toBe('deploy.yaml');
    expect(normalizeWorkflow('../evil.yml')).toBeNull();
    expect(normalizeWorkflow('pulumi')).toBeNull();
  });
});
