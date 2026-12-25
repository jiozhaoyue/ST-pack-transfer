import { describe, it, expect, beforeEach, vi } from 'vitest';
import { bridgeAwareFetch, hasPrivilegedCorsBridge } from '../src/core/cors-bridge.js';
import { exchangeOAuthCode } from '../src/core/git-oauth.js';
import { createWebdavClient } from '../src/core/webdav-client.js';

function cleanBridges() {
  delete globalThis.__TAVERN_CORS_BRIDGE__;
  delete globalThis.__PURELUKER_CORS_BRIDGE__;
  delete globalThis.__PURELUKER_SMART_FETCH__;
}

describe('ST-pack-transfer unified CORS bridge integration', () => {
  beforeEach(() => {
    cleanBridges();
    vi.restoreAllMocks();
  });

  it('routes GitHub OAuth code exchange through __TAVERN_CORS_BRIDGE__ without needing a CORS proxy', async () => {
    // Without bridge or proxy, GitHub browser OAuth returns cors error
    const blocked = await exchangeOAuthCode({
      site: 'github',
      clientId: 'cid',
      code: 'abc',
      redirectUri: 'https://app.example/cb',
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toBe('cors');

    // With Tavern-CORS-Bridge mounted, GitHub OAuth succeeds directly
    globalThis.__TAVERN_CORS_BRIDGE__ = {
      version: '1.0.0',
      transport: 'gm-xmlhttprequest',
      fetch: vi.fn(async () => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        bodyText: JSON.stringify({ access_token: 'gho_test_token', scope: 'repo' }),
      })),
    };
    expect(hasPrivilegedCorsBridge()).toBe(true);
    const ok = await exchangeOAuthCode({
      site: 'github',
      clientId: 'cid',
      code: 'abc',
      redirectUri: 'https://app.example/cb',
    });
    expect(ok.ok).toBe(true);
    expect(ok.accessToken).toBe('gho_test_token');
  });

  it('routes WebDAV requests through __PURELUKER_SMART_FETCH__ when present', async () => {
    const smartSpy = vi.fn(async () => ({
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
      bodyBytes: new TextEncoder().encode('hello-dav'),
    }));
    globalThis.__PURELUKER_SMART_FETCH__ = smartSpy;

    const dav = createWebdavClient({
      config: { baseUrl: 'http://192.168.1.20:5244/dav', username: 'u', password: 'p' },
    });
    const res = await dav.getObject('backup.json');
    expect(smartSpy).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
    expect(new TextDecoder().decode(res.bytes)).toBe('hello-dav');
  });

  it('routes LAN HTTP requests via bridgeAwareFetch with base64 binary round-trip', async () => {
    globalThis.__TAVERN_CORS_BRIDGE__ = {
      version: '1.0.0',
      transport: 'gm-xmlhttprequest',
      fetch: vi.fn(async () => ({
        status: 200,
        headers: { 'content-type': 'application/zip' },
        bodyBase64: btoa('PK-zip-bytes'),
      })),
    };
    const res = await bridgeAwareFetch('http://192.168.0.105:8000/api/transfer/pack.zip');
    expect(res.ok).toBe(true);
    expect(await res.text()).toBe('PK-zip-bytes');
  });
});
