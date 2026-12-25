/**
 * Neutral host HTTP bridge detector and fetch wrapper.
 * Strictly consumes the standard `window.__HOST_BRIDGE__` contract (returns standard Web Response).
 */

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
    if (b && typeof b.fetch === 'function') {
      return { kind: b.transport || 'host-bridge', bridge: b };
    }
  }
  return null;
}

export function hasPrivilegedCorsBridge() {
  const detected = detectCorsBridge();
  if (!detected || typeof detected.bridge.capabilities !== 'function') return false;
  return Boolean(detected.bridge.capabilities()?.crossOriginHttp);
}

export async function bridgeAwareFetch(input, init = {}) {
  const detected = detectCorsBridge();
  if (!detected) {
    return globalThis.fetch(input, init);
  }
  return detected.bridge.fetch(input, init);
}

export function resolveDefaultFetch(explicitFetch) {
  if (typeof explicitFetch === 'function') return explicitFetch;
  return bridgeAwareFetch;
}
