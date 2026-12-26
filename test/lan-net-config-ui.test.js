import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PUBLIC_STUN_URLS,
  readRtcNetworkConfig,
  saveRtcNetworkConfig,
  resolveRtcIceServers,
} from '../src/core/lan-transfer.js';

describe('LAN cross-network config end-to-end persistence & summary visibility', () => {
  function makeStorage() {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
    };
  }

  it('survives save -> re-hydrate -> clear -> re-hydrate -> reset without losing text or silent fallback', () => {
    const storage = makeStorage();
    // 1. Initial load exposes default STUN URLs visibly
    const initCfg = readRtcNetworkConfig(storage);
    expect(initCfg.stunServers).toEqual([...DEFAULT_PUBLIC_STUN_URLS]);

    // 2. User edits STUN + signaling + TURN and saves
    const saved = saveRtcNetworkConfig({
      stunServers: ['stun:stun.myhost.example:3478'],
      signalingUrl: 'https://signal.myhost.example/',
      customIceServers: [{ urls: 'turn:turn.myhost.example:3478', username: 'alice', credential: 'pw' }],
    }, storage);
    expect(saved.stunServers).toEqual(['stun:stun.myhost.example:3478']);
    expect(saved.signalingUrl).toBe('https://signal.myhost.example');

    // Re-hydrate must keep exact user input
    const rehydrated = readRtcNetworkConfig(storage);
    expect(rehydrated.stunServers).toEqual(['stun:stun.myhost.example:3478']);
    expect(rehydrated.signalingUrl).toBe('https://signal.myhost.example');
    expect(rehydrated.customIceServers).toEqual([
      { urls: 'turn:turn.myhost.example:3478', username: 'alice', credential: 'pw' },
    ]);

    // 3. Clear STUN -> pure offline LAN (zero hidden default STUN fallback)
    saveRtcNetworkConfig({ stunServers: [], customIceServers: [] }, storage);
    const offline = readRtcNetworkConfig(storage);
    expect(offline.stunServers).toEqual([]);
    expect(resolveRtcIceServers(offline).iceServers).toEqual([]);

    // 4. Reset defaults -> restores initial public STUNs
    saveRtcNetworkConfig({
      stunServers: [...DEFAULT_PUBLIC_STUN_URLS],
      signalingUrl: '',
      customIceServers: [],
    }, storage);
    const reset = readRtcNetworkConfig(storage);
    expect(reset.stunServers).toEqual([...DEFAULT_PUBLIC_STUN_URLS]);
    expect(reset.signalingUrl).toBe('');
  });
});
