import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_PUBLIC_STUN_SERVERS,
  DEFAULT_PUBLIC_STUN_URLS,
  parseStunServerList,
  readRtcNetworkConfig,
  saveRtcNetworkConfig,
  resolveRtcIceServers,
  createSignalingRoom,
  fetchSignalingRoom,
  submitSignalingAnswer,
} from '../src/core/lan-transfer.js';

describe('ST-pack-transfer cross-network WebRTC STUN & signaling', () => {
  it('prefills default STUN visibly and strictly honors empty stunServers with zero hidden fallback', () => {
    const def = resolveRtcIceServers(readRtcNetworkConfig(null));
    expect(def.iceServers.map((s) => s.urls)).toEqual(DEFAULT_PUBLIC_STUN_SERVERS.map((s) => s.urls));

    // Zero hidden fallback when stunServers is explicitly cleared
    const cleared = resolveRtcIceServers({ stunServers: [], customIceServers: [] });
    expect(cleared.iceServers).toEqual([]);

    // Custom STUN list overrides defaults completely
    const customOnly = resolveRtcIceServers({
      stunServers: ['stun:stun.example.org:3478'],
      customIceServers: [],
    });
    expect(customOnly.iceServers).toEqual([{ urls: 'stun:stun.example.org:3478' }]);

    // Legacy enablePublicStun: false still yields []
    const lanOnly = resolveRtcIceServers({ enablePublicStun: false, customIceServers: [] });
    expect(lanOnly.iceServers).toEqual([]);

    const withTurn = resolveRtcIceServers({
      stunServers: [...DEFAULT_PUBLIC_STUN_URLS],
      customIceServers: [{ urls: 'turn:turn.example.com:3478', username: 'u', credential: 'p' }],
    });
    expect(withTurn.iceServers).toHaveLength(DEFAULT_PUBLIC_STUN_SERVERS.length + 1);
    expect(withTurn.iceServers.at(-1).urls).toBe('turn:turn.example.com:3478');
  });

  it('normalizes multi-line STUN input with parseStunServerList', () => {
    expect(parseStunServerList('stun.cloudflare.com:3478\nstun:stun.l.google.com:19302, stun.cloudflare.com:3478')).toEqual([
      'stun:stun.cloudflare.com:3478',
      'stun:stun.l.google.com:19302',
    ]);
    expect(parseStunServerList('')).toEqual([]);
  });

  it('persists RTC network config to storage (including empty stunServers)', () => {
    const map = new Map();
    const storage = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => map.set(k, v),
    };
    saveRtcNetworkConfig({
      stunServers: ['stun:stun.custom.test:3478'],
      signalingUrl: 'https://sig.example.workers.dev/',
    }, storage);
    expect(readRtcNetworkConfig(storage)).toEqual({
      stunServers: ['stun:stun.custom.test:3478'],
      enablePublicStun: true,
      customIceServers: [],
      signalingUrl: 'https://sig.example.workers.dev',
    });

    saveRtcNetworkConfig({ stunServers: [] }, storage);
    expect(readRtcNetworkConfig(storage)).toEqual({
      stunServers: [],
      enablePublicStun: false,
      customIceServers: [],
      signalingUrl: 'https://sig.example.workers.dev',
    });
  });

  it('exchanges offer and answer via lightweight signaling endpoints', async () => {
    const rooms = new Map();
    const mockFetch = vi.fn(async (url, init = {}) => {
      if (url.endsWith('/v1/room') && init.method === 'POST') {
        const body = JSON.parse(init.body);
        rooms.set('AB12CD', { offerCode: body.offerCode, answerCode: '', expiresAt: Date.now() + 600000 });
        return new Response(JSON.stringify({ roomCode: 'AB12CD', expiresAt: Date.now() + 600000 }), { status: 201 });
      }
      if (url.endsWith('/v1/room/AB12CD/answer') && init.method === 'POST') {
        const body = JSON.parse(init.body);
        rooms.get('AB12CD').answerCode = body.answerCode;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/v1/room/AB12CD')) {
        return new Response(JSON.stringify(rooms.get('AB12CD')), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const created = await createSignalingRoom('https://sig.example.workers.dev', 'SZC1.n.offer', { fetchImpl: mockFetch });
    expect(created.roomCode).toBe('AB12CD');
    const fetched = await fetchSignalingRoom('https://sig.example.workers.dev', 'ab12cd', { fetchImpl: mockFetch });
    expect(fetched.offerCode).toBe('SZC1.n.offer');
    await submitSignalingAnswer('https://sig.example.workers.dev', 'AB12CD', 'SZC1.n.answer', { fetchImpl: mockFetch });
    const updated = await fetchSignalingRoom('https://sig.example.workers.dev', 'AB12CD', { fetchImpl: mockFetch });
    expect(updated.answerCode).toBe('SZC1.n.answer');
  });
});

describe('cross-network UI wiring and docs sync', () => {
  it('exposes visible STUN/TURN/signaling controls in workbench-template and wires them in panel/view', () => {
    const root = path.resolve(import.meta.dirname, '..');
    const tpl = fs.readFileSync(path.join(root, 'src/ui/workbench-template.js'), 'utf8');
    const panel = fs.readFileSync(path.join(root, 'src/ui/lan-transfer-panel.js'), 'utf8');
    const view = fs.readFileSync(path.join(root, 'src/ui/workbench-view.js'), 'utf8');

    for (const id of [
      'lan-net-details',
      'lan-net-summary-status',
      'lan-net-stun-list',
      'lan-net-signaling-url',
      'lan-net-turn-url',
      'lan-net-turn-user',
      'lan-net-turn-pass',
      'lan-net-save',
      'lan-net-clear-stun',
      'lan-net-reset',
    ]) {
      expect(tpl).toContain(`id="${id}"`);
    }
    expect(panel).toContain('createSignalingRoom');
    expect(panel).toContain('fetchSignalingRoom');
    expect(panel).toContain('submitSignalingAnswer');
    expect(panel).toContain('saveRtcNetworkConfig');
    expect(view).toContain('lan-net-save');
    expect(view).toContain('lan-net-clear-stun');
    expect(view).toContain('lan.peer.roomCodeLabel');
  });

  it('persists custom TURN server and signalingUrl via saveRtcNetworkConfig', () => {
    const store = new Map();
    const memStorage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
    };
    const saved = saveRtcNetworkConfig({
      stunServers: [],
      signalingUrl: 'https://sig.example.workers.dev/',
      customIceServers: [{ urls: 'turn:turn.example.com:3478', username: 'u', credential: 'p' }],
    }, memStorage);
    expect(saved.signalingUrl).toBe('https://sig.example.workers.dev');
    const loaded = readRtcNetworkConfig(memStorage);
    expect(loaded.stunServers).toEqual([]);
    expect(loaded.enablePublicStun).toBe(false);
    expect(loaded.signalingUrl).toBe('https://sig.example.workers.dev');
    expect(resolveRtcIceServers(loaded).iceServers).toEqual([
      { urls: 'turn:turn.example.com:3478', username: 'u', credential: 'p' },
    ]);
  });
});
