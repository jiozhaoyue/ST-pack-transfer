import { describe, expect, it } from "vitest";
import {
  createPeerHub,
  deviceBadgeTone,
  filterImportsByDevice,
  formatDeviceBadgeText,
  readOrCreateLocalDeviceIdentity,
  saveLocalDeviceLabel,
  summarizeImportSources,
} from "../src/core/lan-peer-hub.js";

function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
}

describe("lan-peer-hub · 多点 P2P 设备枢纽与导入区设备号隔离", () => {
  it("持久化生成本机短设备号并支持保存设备别名", () => {
    const st = memStorage();
    const id1 = readOrCreateLocalDeviceIdentity(st);
    expect(id1.deviceId).toMatch(/^DEV-[0-9A-F]{4}$/);
    const id2 = readOrCreateLocalDeviceIdentity(st);
    expect(id2.deviceId).toBe(id1.deviceId);
    expect(saveLocalDeviceLabel("台式机-Luker", st)).toBe(true);
    expect(readOrCreateLocalDeviceIdentity(st).deviceLabel).toBe("台式机-Luker");
  });

  it("支持同时连多台与被多台连，按引用分发主数据包列表零重复", () => {
    const hub = createPeerHub();
    hub.upsertPeer("DEV-A1B2", { deviceLabel: "手机", direction: "outbound", status: "connected" });
    hub.upsertPeer("DEV-C3D4", { deviceLabel: "平板", direction: "inbound", status: "connected" });
    expect(hub.listConnectedPeers()).toHaveLength(2);
    expect(hub.getPeer("DEV-A1B2").sessionKey).toBe("peer:DEV-A1B2");

    const r1 = hub.enqueuePackages(["DEV-A1B2", "DEV-C3D4"], ["pack-1", "pack-2"]);
    expect(r1.updatedDevices).toEqual(["DEV-A1B2", "DEV-C3D4"]);
    expect(r1.addedCount).toBe(4);
    // 重复入队自动去重
    const r2 = hub.enqueuePackages(["DEV-A1B2"], ["pack-1"]);
    expect(r2.addedCount).toBe(0);
    expect(hub.dequeueNext("DEV-A1B2")).toBe("pack-1");
    expect(hub.getPeer("DEV-A1B2").queue).toEqual(["pack-2"]);
  });

  it("导入区按来源设备号分组统计、稳定着色与精准筛选防混包", () => {
    const items = [
      { id: "p1", name: "a.zip" },
      { id: "p2", name: "a.zip", source: { kind: "lan", deviceId: "DEV-A1B2", deviceLabel: "手机" } },
      { id: "p3", name: "b.zip", source: { kind: "lan", deviceId: "DEV-A1B2", deviceLabel: "手机" } },
      { id: "p4", name: "a.zip", source: { kind: "lan", deviceId: "DEV-C3D4", deviceLabel: "平板" } },
    ];
    const summary = summarizeImportSources(items);
    expect(summary.total).toBe(4);
    expect(summary.localCount).toBe(1);
    expect(summary.devices).toHaveLength(2);
    expect(deviceBadgeTone("DEV-A1B2")).toBe(deviceBadgeTone("dev-a1b2"));
    expect(formatDeviceBadgeText(items[1].source)).toBe("手机 · DEV-A1B2");

    expect(filterImportsByDevice(items, "all")).toHaveLength(4);
    expect(filterImportsByDevice(items, "local").map((x) => x.id)).toEqual(["p1"]);
    expect(filterImportsByDevice(items, "DEV-A1B2").map((x) => x.id)).toEqual(["p2", "p3"]);
    expect(filterImportsByDevice(items, "DEV-C3D4").map((x) => x.id)).toEqual(["p4"]);
  });
});
