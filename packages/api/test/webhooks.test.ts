import { describe, expect, it } from 'vitest';
import {
  eventMatches,
  normalizeEvents,
  retryDelaySeconds,
  signPayload,
  validateWebhookUrl,
} from '../src/lib/webhooks';

describe('normalizeEvents', () => {
  it('defaults to all events', () => {
    expect(normalizeEvents(undefined)).toEqual(['*']);
    expect(normalizeEvents([])).toEqual(['*']);
  });

  it('deduplicates known events and rejects unknown names', () => {
    expect(normalizeEvents([' stack.create ', 'stack.create', 'update.complete'])).toEqual([
      'stack.create',
      'update.complete',
    ]);
    expect(normalizeEvents(['unknown'])).toBeNull();
    expect(normalizeEvents('stack.create')).toBeNull();
  });
});

describe('eventMatches', () => {
  it('matches wildcard and exact subscriptions', () => {
    expect(eventMatches('["*"]', 'stack.create')).toBe(true);
    expect(eventMatches('["stack.create"]', 'stack.create')).toBe(true);
    expect(eventMatches('["update.complete"]', 'stack.create')).toBe(false);
    expect(eventMatches('not json', 'stack.create')).toBe(false);
  });
});

describe('validateWebhookUrl', () => {
  it('accepts https and loopback http', () => {
    expect(validateWebhookUrl('https://hooks.example.com/events')).toBe(
      'https://hooks.example.com/events',
    );
    expect(validateWebhookUrl('http://127.0.0.1:9000/hook')).toBe('http://127.0.0.1:9000/hook');
    expect(validateWebhookUrl('http://localhost:9000/hook')).toBe('http://localhost:9000/hook');
  });

  it('rejects unsupported or credentialed URLs', () => {
    for (const bad of [
      '',
      'not a url',
      'http://example.com/hook',
      'ftp://example.com/hook',
      'https://user:pass@example.com/hook',
    ]) {
      expect(validateWebhookUrl(bad)).toBeNull();
    }
  });
});

describe('webhook signing and backoff', () => {
  it('signs timestamp.body with HMAC-SHA256', async () => {
    expect(await signPayload('Jefe', '1700000000', 'hello')).toBe(
      'sha256=86c50c1641104be705d03ec157106bfe13e510a12e037d6e6eab275dda9f871f',
    );
  });

  it('applies exponential backoff with a cap', () => {
    expect(retryDelaySeconds(1, 30)).toBe(30);
    expect(retryDelaySeconds(2, 30)).toBe(60);
    expect(retryDelaySeconds(3, 30)).toBe(120);
    expect(retryDelaySeconds(20, 30)).toBe(3600);
    expect(retryDelaySeconds(1, 0)).toBe(0);
  });
});
