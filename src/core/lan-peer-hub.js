/**
 * 多点 P2P 互联设备枢纽（纯逻辑，无 DOM）。
 *
 * 解决既有单连接 `PEER_SESSION_KEY = 'peer'` 与局域网自建冗余包列表的耦合：
 * - 本机持有持久化短设备号（如 `DEV-A3F9`）与可编辑设备名；
 * - 用 `Map<deviceId, PeerSlot>` 同时管理多台在线设备（既可主动连多台，也可被多台连）；
 * - 每台设备维护按 `packId` 引用的独立待发队列（零拷贝复用主数据包列表）；
 * - 为导入区提供按 `deviceId` 固定哈希的稳定徽章色槽与按设备筛选/分组统计。
 */

export const DEVICE_ID_STORAGE_KEY = 'st-pack-transfer:lan-device-id';
export const DEVICE_LABEL_STORAGE_KEY = 'st-pack-transfer:lan-device-label';

const DEVICE_BADGE_TONES = [
  'tone-cyan',
  'tone-violet',
  'tone-amber',
  'tone-emerald',
  'tone-rose',
  'tone-sky',
];

function randomHex4() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const buf = new Uint8Array(2);
      crypto.getRandomValues(buf);
      return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
    }
  } catch { /* fallback */ }
  return Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0').toUpperCase();
}

/** 读取或生成持久化本机设备身份 `{ deviceId, deviceLabel }`。 */
export function readOrCreateLocalDeviceIdentity(storage = null) {
  const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
  let deviceId = '';
  let deviceLabel = '';
  try {
    deviceId = String(store?.getItem?.(DEVICE_ID_STORAGE_KEY) || '').trim();
    deviceLabel = String(store?.getItem?.(DEVICE_LABEL_STORAGE_KEY) || '').trim();
  } catch { /* ignore */ }
  if (!/^DEV-[0-9A-F]{4,8}$/i.test(deviceId)) {
    deviceId = `DEV-${randomHex4()}`;
    try { store?.setItem?.(DEVICE_ID_STORAGE_KEY, deviceId); } catch { /* ignore */ }
  }
  return { deviceId: deviceId.toUpperCase(), deviceLabel };
}

/** 更新本机可读设备名。 */
export function saveLocalDeviceLabel(label, storage = null) {
  const clean = String(label || '').trim().slice(0, 32);
  const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
  try {
    store?.setItem?.(DEVICE_LABEL_STORAGE_KEY, clean);
    return true;
  } catch {
    return false;
  }
}

/** 为任意 `deviceId` 计算稳定一致的视觉色槽类（同设备永远同色，防多设备混包）。 */
export function deviceBadgeTone(deviceId) {
  const key = String(deviceId || '').trim().toUpperCase();
  if (!key) return DEVICE_BADGE_TONES[0];
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = ((hash * 31) + key.charCodeAt(i)) >>> 0;
  }
  return DEVICE_BADGE_TONES[hash % DEVICE_BADGE_TONES.length];
}

/** 构造规范化的来源设备标签文本。 */
export function formatDeviceBadgeText(source) {
  if (!source || source.kind !== 'lan') return '';
  const id = String(source.deviceId || '').trim();
  const label = String(source.deviceLabel || '').trim();
  if (label && id) return `${label} · ${id}`;
  return label || id;
}

/**
 * 统计导入区按来源设备分组的计数，用于渲染导入区顶栏设备筛选条。
 * @param {Array<{ source?: { kind?: string, deviceId?: string, deviceLabel?: string } }>} items
 * @returns {{ total: number, localCount: number, devices: Array<{ deviceId: string, deviceLabel: string, count: number, tone: string }> }}
 */
export function summarizeImportSources(items) {
  const list = Array.isArray(items) ? items : [];
  let localCount = 0;
  const byDev = new Map();
  for (const item of list) {
    const src = item?.source;
    if (src?.kind === 'lan' && src.deviceId) {
      const id = String(src.deviceId).trim().toUpperCase();
      const prev = byDev.get(id);
      if (prev) {
        prev.count += 1;
        if (!prev.deviceLabel && src.deviceLabel) prev.deviceLabel = String(src.deviceLabel).trim();
      } else {
        byDev.set(id, {
          deviceId: id,
          deviceLabel: String(src.deviceLabel || '').trim(),
          count: 1,
          tone: deviceBadgeTone(id),
        });
      }
    } else {
      localCount += 1;
    }
  }
  return {
    total: list.length,
    localCount,
    devices: [...byDev.values()],
  };
}

/** 按设备筛选条件过滤导入区数据包列表。 */
export function filterImportsByDevice(items, filterKey = 'all') {
  const list = Array.isArray(items) ? items : [];
  const key = String(filterKey || 'all').trim();
  if (!key || key === 'all') return list;
  if (key === 'local') {
    return list.filter((item) => item?.source?.kind !== 'lan' || !item?.source?.deviceId);
  }
  const target = key.toUpperCase();
  return list.filter((item) => item?.source?.kind === 'lan' && String(item?.source?.deviceId || '').trim().toUpperCase() === target);
}

/**
 * 创建多点 P2P 设备枢纽：管理多台同时连接设备及其按 `packId` 引用的待发队列。
 */
export function createPeerHub({ onChange = null } = {}) {
  /** @type {Map<string, { deviceId: string, deviceLabel: string, direction: 'outbound' | 'inbound', status: 'connecting' | 'connected' | 'transferring' | 'disconnected', queue: string[], progress: number, connectedAt: number, sessionKey: string, meta?: Record<string, any> }>} */
  const peers = new Map();
  const notify = () => { if (typeof onChange === 'function') onChange(listPeers()); };

  function normalizeId(deviceId) {
    return String(deviceId || '').trim().toUpperCase();
  }

  function upsertPeer(deviceId, patch = {}) {
    const id = normalizeId(deviceId);
    if (!id) throw new Error('deviceId is required');
    const prev = peers.get(id);
    const next = prev
      ? {
        ...prev,
        ...patch,
        deviceId: id,
        queue: Array.isArray(patch.queue) ? [...patch.queue] : prev.queue,
      }
      : {
        deviceId: id,
        deviceLabel: String(patch.deviceLabel || '').trim(),
        direction: patch.direction === 'inbound' ? 'inbound' : 'outbound',
        status: patch.status || 'connecting',
        queue: Array.isArray(patch.queue) ? [...patch.queue] : [],
        progress: Number.isFinite(patch.progress) ? patch.progress : 0,
        connectedAt: Date.now(),
        sessionKey: `peer:${id}`,
        meta: patch.meta || {},
      };
    peers.set(id, next);
    notify();
    return { ...next, queue: [...next.queue] };
  }

  function removePeer(deviceId) {
    const id = normalizeId(deviceId);
    if (!peers.has(id)) return false;
    peers.delete(id);
    notify();
    return true;
  }

  function getPeer(deviceId) {
    const entry = peers.get(normalizeId(deviceId));
    return entry ? { ...entry, queue: [...entry.queue] } : null;
  }

  function listPeers() {
    return [...peers.values()].map((p) => ({ ...p, queue: [...p.queue], tone: deviceBadgeTone(p.deviceId) }));
  }

  function listConnectedPeers() {
    return listPeers().filter((p) => p.status === 'connected' || p.status === 'transferring');
  }

  /**
   * 按引用将主数据包列表中的 `packIds` 分发复制到指定的一台或多台设备待发队列（自动去重）。
   * @param {string[]} deviceIds
   * @param {string[]} packIds
   * @returns {{ updatedDevices: string[], addedCount: number }}
   */
  function enqueuePackages(deviceIds, packIds) {
    const targets = (Array.isArray(deviceIds) ? deviceIds : [deviceIds]).map(normalizeId).filter(Boolean);
    const ids = (Array.isArray(packIds) ? packIds : [packIds]).map((x) => String(x || '').trim()).filter(Boolean);
    const updatedDevices = [];
    let addedCount = 0;
    for (const devId of targets) {
      const slot = peers.get(devId);
      if (!slot) continue;
      let changed = false;
      for (const pid of ids) {
        if (!slot.queue.includes(pid)) {
          slot.queue.push(pid);
          addedCount += 1;
          changed = true;
        }
      }
      if (changed) updatedDevices.push(devId);
    }
    if (updatedDevices.length > 0) notify();
    return { updatedDevices, addedCount };
  }

  function removePackageFromQueue(deviceId, packId) {
    const slot = peers.get(normalizeId(deviceId));
    if (!slot) return false;
    const before = slot.queue.length;
    slot.queue = slot.queue.filter((x) => x !== String(packId || '').trim());
    if (slot.queue.length !== before) {
      notify();
      return true;
    }
    return false;
  }

  function clearQueue(deviceId) {
    const slot = peers.get(normalizeId(deviceId));
    if (!slot || slot.queue.length === 0) return false;
    slot.queue = [];
    notify();
    return true;
  }

  function dequeueNext(deviceId) {
    const slot = peers.get(normalizeId(deviceId));
    if (!slot || slot.queue.length === 0) return null;
    const nextId = slot.queue.shift();
    notify();
    return nextId;
  }

  return Object.freeze({
    upsertPeer,
    removePeer,
    getPeer,
    listPeers,
    listConnectedPeers,
    enqueuePackages,
    removePackageFromQueue,
    clearQueue,
    dequeueNext,
  });
}
