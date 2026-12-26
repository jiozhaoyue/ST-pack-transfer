import { describe, expect, it, vi } from 'vitest';
import {
  installGitFetchInterceptor,
  matchGitApiTarget,
  isExtensionGitApiUrl,
} from '../src/core/git-fetch-interceptor.js';

const ACCOUNTS = [
  { id: 'gh1', site: 'github', host: 'github.com', secret: 'ghp_demo_token_1234', isDefault: true },
  { id: 'gl1', site: 'gitlab', host: 'gitlab.com', secret: 'glpat_demo_5678', isDefault: true },
];

describe('git-fetch-interceptor (pack global frontend Git takeover)', () => {
  it('recognizes Git API hosts and host native extension Git routes', () => {
    expect(matchGitApiTarget('https://api.github.com/repos/a/b')).toEqual({ site: 'github', host: 'github.com' });
    expect(matchGitApiTarget('https://gitlab.com/api/v4/projects/1')).toEqual({ site: 'gitlab', host: 'gitlab.com' });
    expect(matchGitApiTarget('https://example.com/hello')).toBeNull();
    expect(isExtensionGitApiUrl('https://127.0.0.1:8443/api/extensions/version')).toBe(true);
    expect(isExtensionGitApiUrl('https://127.0.0.1:8443/api/extensions/update')).toBe(true);
    expect(isExtensionGitApiUrl('https://127.0.0.1:8443/api/characters/all')).toBe(false);
  });

  it('injects Authorization Bearer token on direct GitHub API calls without overriding explicit auth', async () => {
    const spy = vi.fn(async () => new Response('{}', { status: 200 }));
    const host = { fetch: spy };
    const handle = installGitFetchInterceptor({ getAccounts: () => ACCOUNTS, target: host });

    await host.fetch('https://api.github.com/repos/jiozhaoyue/ST-pack-transfer', {
      headers: { Accept: 'application/vnd.github+json' },
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1].headers).toEqual({
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer ghp_demo_token_1234',
    });

    // Must NOT override caller-supplied Authorization header
    await host.fetch('https://api.github.com/repos/jiozhaoyue/ST-pack-transfer', {
      headers: { Authorization: 'Bearer custom_token' },
    });
    expect(spy.mock.calls[1][1]).toEqual({ headers: { Authorization: 'Bearer custom_token' } });

    handle.uninstall();
    expect(host.fetch).toBe(spy);
  });

  it('attaches optional token to native /api/extensions/* POST JSON without touching explicit token or non-git routes', async () => {
    const spy = vi.fn(async () => new Response('{}', { status: 200 }));
    const host = { fetch: spy };
    const handle = installGitFetchInterceptor({ getAccounts: () => ACCOUNTS, target: host });

    await host.fetch('https://127.0.0.1:8443/api/extensions/version', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ extensionName: 'ST-pack-transfer', global: true }),
    });
    expect(JSON.parse(spy.mock.calls[0][1].body)).toEqual({
      extensionName: 'ST-pack-transfer',
      global: true,
      token: 'ghp_demo_token_1234',
    });

    // Must NOT override caller-supplied token
    await host.fetch('https://127.0.0.1:8443/api/extensions/install', {
      method: 'POST',
      body: JSON.stringify({ url: 'https://github.com/a/b', token: 'explicit_tok' }),
    });
    expect(JSON.parse(spy.mock.calls[1][1].body).token).toBe('explicit_tok');

    // Non-git route untouched
    await host.fetch('https://127.0.0.1:8443/api/settings/get', {
      method: 'POST',
      body: JSON.stringify({ foo: 'bar' }),
    });
    expect(JSON.parse(spy.mock.calls[2][1].body)).toEqual({ foo: 'bar' });

    handle.uninstall();
  });

  it('is idempotent when installed multiple times', () => {
    const spy = vi.fn(async () => new Response('{}', { status: 200 }));
    const host = { fetch: spy };
    const h1 = installGitFetchInterceptor({ getAccounts: () => [], target: host });
    const wrapped = host.fetch;
    const h2 = installGitFetchInterceptor({ getAccounts: () => ACCOUNTS, target: host });
    expect(host.fetch).toBe(wrapped);
    expect(h2.active).toBe(true);
    h1.uninstall();
    expect(host.fetch).toBe(spy);
  });
});
