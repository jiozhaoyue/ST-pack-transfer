/**
 * Neutral host HTTP bridge detector and fetch wrapper.
 * Automatically reuses `window.__HOST_BRIDGE__` when present, falling back to standard `fetch`.
 */

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function normalizeHeaders(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    headers.forEach((v, k) => { out[k] = v; });
  } else if (Array.isArray(headers)) {
    for (const [k, v] of headers) out[k] = String(v);
  } else {
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined) out[k] = String(v);
    }
  }
  return out;
}

function toFetchResponse(res) {
  if (res instanceof Response) return res;
  const status = Number(res?.status) || 200;
  const noBody = status === 204 || status === 205 || status === 304;
  let body = null;
  if (!noBody) {
    if (res?.bodyBytes instanceof Uint8Array) body = res.bodyBytes;
    else if (typeof res?.bodyBase64 === 'string') body = base64ToBytes(res.bodyBase64);
    else if (typeof res?.bodyText === 'string') body = res.bodyText;
  }
  return new Response(body, {
    status,
    statusText: res?.statusText || '',
    headers: res?.headers || {},
  });
}

function getCandidateScopes() {
  const scopes = [globalThis];
  try {
    if (typeof window !== 'undefined' && window.parent && window.parent !== window) scopes.push(window.parent);
  } catch { /* cross-origin */ }
  try {
    if (typeof window !== 'undefined' && window.top && window.top !== window) scopes.push(window.top);
  } catch { /* cross-origin */ }
  return scopes;
}

export function detectCorsBridge() {
  for (const scope of getCandidateScopes()) {
    const b = scope?.__HOST_BRIDGE__;
    if (b && (typeof b.fetch === 'function' || typeof b.request === 'function')) {
      return { kind: b.transport || 'host-bridge', bridge: b };
    }
  }
  return null;
}

export function hasPrivilegedCorsBridge() {
  const detected = detectCorsBridge();
  if (!detected) return false;
  if (typeof detected.bridge?.capabilities === 'function') {
    const caps = detected.bridge.capabilities();
    return Boolean(caps?.cors ?? caps?.crossOriginHttp);
  }
  return detected.kind !== 'direct-fetch';
}

export async function bridgeAwareFetch(input, init = {}) {
  const detected = detectCorsBridge();
  if (!detected) {
    return globalThis.fetch(input, init);
  }
  if (typeof detected.bridge.fetch === 'function') {
    return toFetchResponse(await detected.bridge.fetch(input, init));
  }
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const method = (init.method || 'GET').toUpperCase();
  const headers = normalizeHeaders(init.headers);
  let bodyBase64;
  if (init.body !== undefined && init.body !== null) {
    if (typeof init.body === 'string') {
      bodyBase64 = bytesToBase64(new TextEncoder().encode(init.body));
    } else if (init.body instanceof Uint8Array) {
      bodyBase64 = bytesToBase64(init.body);
    } else if (init.body instanceof ArrayBuffer) {
      bodyBase64 = bytesToBase64(new Uint8Array(init.body));
    } else if (typeof Blob !== 'undefined' && init.body instanceof Blob) {
      bodyBase64 = bytesToBase64(new Uint8Array(await init.body.arrayBuffer()));
    } else {
      bodyBase64 = bytesToBase64(new TextEncoder().encode(String(init.body)));
    }
  }
  return toFetchResponse(await detected.bridge.request({ url, method, headers, bodyBase64 }));
}

export function resolveDefaultFetch(explicitFetch) {
  if (typeof explicitFetch === 'function') return explicitFetch;
  return bridgeAwareFetch;
}
