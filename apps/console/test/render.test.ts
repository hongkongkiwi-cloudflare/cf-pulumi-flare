import { describe, expect, it } from 'vitest';
import { timingSafeEqual } from '../src/index';
import { escapeHtml, layout, statusBadge } from '../src/render';

describe('escapeHtml', () => {
  it('escapes every context-breaking character', () => {
    expect(escapeHtml(`<img src=x onerror="alert('x')">&`)).toBe(
      '&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt;&amp;',
    );
  });
});

describe('statusBadge', () => {
  it('maps results to tones', () => {
    expect(statusBadge('succeeded')).toContain('badge ok');
    expect(statusBadge('failed')).toContain('badge bad');
    expect(statusBadge('running')).toContain('badge busy');
    expect(statusBadge('')).toContain('unknown');
  });
});

describe('layout', () => {
  it('escapes the subtitle and title', () => {
    const html = layout('<x>', '<script>', '<p>body</p>');
    expect(html).toContain('&lt;x&gt;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('<p>body</p>');
  });
});

describe('timingSafeEqual', () => {
  it('compares equal-length secrets only', () => {
    expect(timingSafeEqual('secret', 'secret')).toBe(true);
    expect(timingSafeEqual('secret', 'secreu')).toBe(false);
    expect(timingSafeEqual('short', 'longer')).toBe(false);
  });
});
