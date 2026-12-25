/**
 * Unified CORS bridge detector & adapter for ST-pack-transfer.
 * Auto-detects `window.__TAVERN_CORS_BRIDGE__` (Tavern-CORS-Bridge Userscript/TavernHelper)
 * and `window.__PURELUKER_SMART_FETCH__` (PureLuker thin shell) across plugin / Web / single-file HTML.
 * Keeps 100% host-native data formats — zero PureLuker-specific format adapters.
 */

function getCandidateWindows() {
  const seen = new Set();
  const list = [];
  const add = (w) => {
    if (w && !seen.has(w)) {
      seen.add(w);
      list.push(w);
    }
  };
  add(globalThis);
  try {
    if (typeof window !== 'undefined') {
      add(window);
      if (window.parent && window.parent !== window) add(window.parent);
      if (window.top && window.top !== window) add(window.top);
    }
  } catch {}
  return list;
}

export function detectCorsBridge() {
  for (const w of getCandidateWindows()) {
    if (typeof w.__PURELUKER_SMART_FETCH__ === 'function') {
      return { kind: 'pureluker-smart-fetch', fn: w.__PURELUKER_SMART_FETCH__ };
    }
    const b = w.__TAVERN_CORS_BRIDGE__ || w.__PURELUKER_CORS_BRIDGE__;
    if (b && typeof b.fetch === 'function') {
      return { kind: b.transport || 'tavern-cors-bridge', bridge: b };
    }
  }
  return null;
}

export function hasPrivilegedCorsBridge() {
  const found = detectCorsBridge();
  if (!found) return false;
  return found.kind !== 'direct-fetch';
}

function base64ToUint8Array(b64) {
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
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) out[String(k)] = String(v);
    return out;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (v != null) out[k] = String(v);
  }
  return out;
}

async function serializeBody(body) {
  if (body == null) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
    const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
    return new TextDecoder().decode(bytes);
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return await body.text();
  }
  return String(body);
}

function toResponseLike({ status = 200, headers = {}, bodyBase64, bodyBytes, bodyText }) {
  const hdrs = new Headers();
  for (const [k, v] of Object.entries(headers || {})) {
    if (v != null) hdrs.set(k, String(v));
  }
  let cachedBytes = null;
  const getBytes = () => {
    if (cachedBytes) return cachedBytes;
    if (bodyBytes instanceof Uint8Array) cachedBytes = bodyBytes;
    else if (bodyBase64) cachedBytes = base64ToUint8Array(bodyBase64);
    else cachedBytes = new TextEncoder().encode(String(bodyText || ''));
    return cachedBytes;
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: hdrs,
    async arrayBuffer() {
      const b = getBytes();
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
    async text() {
      if (typeof bodyText === 'string') return bodyText;
      return new TextDecoder().decode(getBytes());
    },
    async json() {
      return JSON.parse(await this.text());
    },
  };
}

export async function bridgeAwareFetch(url, init = {}, fallbackFetch = globalThis.fetch) {
  const found = detectCorsBridge();
  if (found && found.kind !== 'direct-fetch') {
    const reqInit = {
      method: (init?.method || 'GET').toUpperCase(),
      headers: normalizeHeaders(init?.headers),
      body: await serializeBody(init?.body),
    };
    if (found.fn) {
      const res = await found.fn(String(url), reqInit);
      return toResponseLike(res);
    }
    if (found.bridge) {
      const res = await found.bridge.fetch(String(url), reqInit);
      return toResponseLike(res);
    }
  }
  return fallbackFetch(url, init);
}

export function resolveDefaultFetch() {
  return hasPrivilegedCorsBridge() ? bridgeAwareFetch : globalThis.fetch;
}
