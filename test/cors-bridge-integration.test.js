import { describe, it, expect, beforeEach, vi } from 'vitest';
import { bridgeAwareFetch, hasPrivilegedCorsBridge } from '../src/core/cors-bridge.js';
import { exchangeOAuthCode } from '../src/core/git-oauth.js';
import { createWebdavClient } from '../src/core/webdav-client.js';

function cleanBridges() {
  delete globalThis.__HOST_BRIDGE__;
}

function makeStandardBridge(fetchFn) {
  return {
    version: 1,
    transport: 'host-native',
    capabilities: () => ({
      crossOriginHttp: true,
      customHeaders: true,
      streaming: true,
      webview: false,
      transport: 'host-native',
    }),
    fetch: fetchFn,
  };
}

describe('Neutral host HTTP bridge integration', () => {
  beforeEach(() => {
    cleanBridges();
    vi.restoreAllMocks();
  });

  it('routes GitHub OAuth code exchange through __HOST_BRIDGE__ without needing a CORS proxy', async () => {
    const blocked = await exchangeOAuthCode({
      site: 'github',
      clientId: 'cid',
      code: 'abc',
      redirectUri: 'https://app.example/cb',
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toBe('cors');

    globalThis.__HOST_BRIDGE__ = makeStandardBridge(
      vi.fn(async () => new Response(JSON.stringify({ access_token: 'gho_test_token', scope: 'repo' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })),
    );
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

  it('routes WebDAV requests through neutral __HOST_BRIDGE__.fetch when present', async () => {
    const spy = vi.fn(async () => new Response(new TextEncoder().encode('hello-dav'), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
    }));
    globalThis.__HOST_BRIDGE__ = makeStandardBridge(spy);

    const dav = createWebdavClient({
      config: { baseUrl: 'http://192.168.1.20:5244/dav', username: 'u', password: 'p' },
    });
    const res = await dav.getObject('backup.json');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
    expect(new TextDecoder().decode(res.bytes)).toBe('hello-dav');
  });

  it('routes LAN HTTP requests via bridgeAwareFetch returning standard Web Response', async () => {
    globalThis.__HOST_BRIDGE__ = makeStandardBridge(
      vi.fn(async () => new Response('PK-zip-bytes', {
        status: 200,
        headers: { 'content-type': 'application/zip' },
      })),
    );
    const res = await bridgeAwareFetch('http://192.168.0.105:8000/api/transfer/pack.zip');
    expect(res).toBeInstanceOf(Response);
    expect(res.ok).toBe(true);
    expect(await res.text()).toBe('PK-zip-bytes');
  });
});
