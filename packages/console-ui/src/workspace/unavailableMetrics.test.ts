import assert from "node:assert/strict";
import test from "node:test";
import type { DeviceMetricKey, MachineProfile, MetricQuality } from "@dsc/shared";
import { formatMetricKeyLabel } from "./formatters.ts";
import { describeUnavailableGroups, groupUnavailableMetrics } from "./unavailableMetrics.ts";

const label = (key: DeviceMetricKey) => formatMetricKeyLabel(key);

function quality(entries: Partial<Record<DeviceMetricKey, MetricQuality>>): Partial<Record<DeviceMetricKey, MetricQuality>> {
  return entries;
}

const virtualMachine: MachineProfile = { virtualMachine: true, virtualizationSignals: ["AppleVirtIOBlockStorageDevice"], smcKeys: 0, smcTemperatureSensors: 0, smcFans: 0 };

test("no unavailable keys means no groups", () => {
  assert.deepEqual(groupUnavailableMetrics(undefined, undefined, undefined, label), []);
  assert.deepEqual(groupUnavailableMetrics([], {}, null, label), []);
});

test("causes are separated instead of being printed as one flat key list", () => {
  // Exactly the macOS virtual machine case: SMC sensors are absent (machine),
  // encode/decode has no public counter (interface), commit/pools do not exist
  // on the platform at all (platform).
  const keys: DeviceMetricKey[] = ["cpuTemperature", "fanRpm", "gpuEncode", "gpuDecode", "memoryCommitted", "storagePools"];
  const groups = groupUnavailableMetrics(keys, quality({
    memoryCommitted: { state: "not_applicable", reason: "Darwin has no equivalent Windows commit limit" },
    storagePools: { state: "not_applicable", reason: "no Proxmox/LVM/ZFS pool source on macOS" },
    cpuTemperature: { state: "unavailable", reason: "虚拟机：宿主没有向客户机暴露 SMC/片上温度传感器" }
  }), virtualMachine, label);
  assert.deepEqual(groups.map((group) => group.id), ["machine", "interface", "platform"]);
  assert.deepEqual(groups.map((group) => group.label), ["虚拟机无此硬件", "平台无公开接口", "平台无此语义"]);
  assert.deepEqual(groups[0].items.map((item) => item.label), ["CPU 温度", "风扇转速"]);
  assert.deepEqual(groups[1].items.map((item) => item.label), ["GPU 编码", "GPU 解码"]);
  // The agent's own reason travels with the item so the UI can show it on hover.
  assert.match(groups[0].items[0].reason ?? "", /虚拟机/);
});

test("the machine group label follows the machine profile", () => {
  const physical = groupUnavailableMetrics(["fanRpm"], quality({ fanRpm: { state: "unavailable" } }), { virtualMachine: false }, label);
  assert.equal(physical[0].label, "本机无此硬件");
  const virtual = groupUnavailableMetrics(["fanRpm"], quality({ fanRpm: { state: "unavailable" } }), virtualMachine, label);
  assert.equal(virtual[0].label, "虚拟机无此硬件");
  // No profile at all still produces a usable label.
  assert.equal(groupUnavailableMetrics(["fanRpm"], undefined, null, label)[0].label, "本机无此硬件");
});

test("duplicate keys are listed once and order is stable", () => {
  const keys: DeviceMetricKey[] = ["gpuEncode", "cpuTemperature", "gpuEncode", "cpuTemperature"];
  const groups = groupUnavailableMetrics(keys, undefined, virtualMachine, label);
  assert.deepEqual(groups.map((group) => group.id), ["machine", "interface"]);
  assert.equal(groups[1].items.length, 1);
  assert.equal(groups[0].items.length, 1);
});

test("an unclassified key is reported as pending instead of being dropped", () => {
  const groups = groupUnavailableMetrics(["fanNote"], quality({ fanNote: { state: "unavailable" } }), undefined, label);
  assert.deepEqual(groups.map((group) => group.id), ["pending"]);
  assert.equal(groups[0].items[0].label, "风扇备注");
});

test("the accessible sentence keeps every group and item", () => {
  const groups = groupUnavailableMetrics(["cpuTemperature", "memoryCommitted"], quality({
    memoryCommitted: { state: "not_applicable" }
  }), virtualMachine, label);
  const sentence = describeUnavailableGroups(groups);
  assert.match(sentence, /虚拟机无此硬件：CPU 温度/);
  assert.match(sentence, /平台无此语义：已提交内存/);
});
