import assert from "node:assert/strict";
import test from "node:test";
import type { MetricsLatest } from "@dsc/shared";
import { describeBattery, describeBatteryHealth, describeClusters, describeNetworkLink, describePower, describePowerSource, extraHardwareRows, formatLinkSpeed } from "./hardwareFacts.ts";
import { formatBytes, formatRate } from "./formatters.ts";

const observedAt = "2026-10-18T00:00:00Z";

function latest(overrides: Partial<MetricsLatest> = {}): MetricsLatest {
  return {
    system: { processCount: 1, threadCount: 1, handleCount: 1 },
    cpuUsagePercent: 0, cpuFrequencyMHz: null, cpuTemperatureC: null, cpuPackages: [],
    memoryUsedBytes: 0, memoryTotalBytes: 0, memoryAvailableBytes: 0, memoryCachedBytes: 0, memoryCommittedBytes: 0, memoryCommitLimitBytes: 0,
    memorySpeedMHz: null, memorySlotCount: null, memoryFormFactor: null,
    swapUsedBytes: 0, swapTotalBytes: 0, diskUsedBytes: 0, diskTotalBytes: 0, networkRxBytesPerSec: 0, networkTxBytesPerSec: 0,
    disks: [], storagePools: [], networkInterfaces: [], gpus: [], temperatureSensors: [], sensorBackends: [], fans: [],
    ...overrides
  };
}

test("a machine without the new sources gets no extra hardware rows", () => {
  assert.deepEqual(extraHardwareRows(latest()), []);
  assert.deepEqual(extraHardwareRows(undefined), []);
});

test("Apple silicon facts are described in the hardware table", () => {
  const rows = extraHardwareRows(latest({
    cpuPackages: [{ id: "cpu-0", name: "Apple M3 Pro", clusters: [{ name: "Performance", coreCount: 6, frequencyMHz: 3204 }, { name: "Efficiency", coreCount: 6, frequencyMHz: null }] }],
    memoryType: "LPDDR5", memoryFormFactor: "On-package", memoryCompressedBytes: 1.5 * 1024 ** 3, memoryPressureLevel: "warning",
    thermal: { observedAt, source: "notify", pressureLevel: "moderate" },
    power: { observedAt, source: "IOReport", systemWatts: 18.24, cpuWatts: 4.1, gpuWatts: 1.25, aneWatts: 0, externalPower: true, adapterRatedWatts: 96 },
    battery: { observedAt, source: "IOPS", chargePercent: 80.4, charging: true, timeRemainingMinutes: 75, netPowerWatts: 30, healthPercent: 91.6, cycleCount: 312, temperatureC: 30.55, condition: "Good" }
  }));
  assert.deepEqual(Object.fromEntries(rows.map((row) => [row.label, row.value])), {
    "CPU 集群": "性能核 6 核 · 3.20 GHz / 能效核 6 核",
    "内存规格": "LPDDR5 · 统一内存（封装内）",
    "压缩内存": "1.5 GB",
    "内存压力": "偏高",
    "热压力": "中等",
    "供电": "外接电源 · 适配器 96 W",
    "功耗": "整机 18.2 W · CPU 4.1 W · GPU 1.3 W · 神经网络引擎 0.0 W",
    "电池": "80% · 充电中 · 充满还需 1 小时 15 分 · 充入 30.0 W",
    "电池健康": "最大容量 92% · 循环 312 次 · 30.6 °C · 状态良好"
  });
});

test("descriptions stay silent without data and do not invent states", () => {
  assert.equal(describePower({ observedAt, source: "x" }), null);
  assert.equal(describePowerSource(null, null), null);
  assert.equal(describePowerSource(null, { observedAt, source: "x", externalPower: false }), "电池供电");
  assert.equal(describeBattery({ observedAt, source: "x", chargePercent: 50, charging: false, externalPower: false, timeRemainingMinutes: 245, netPowerWatts: -12.45 }), "50% · 放电中 · 剩余 4 小时 5 分 · 放出 12.4 W");
  assert.equal(describeBattery({ observedAt, source: "x", chargePercent: 100, fullyCharged: true, charging: false, externalPower: true }), "100% · 已充满");
  assert.equal(describeBatteryHealth({ observedAt, source: "x", condition: "Service Recommended" }), "建议维修");
  assert.equal(describeClusters([]), null);
});

test("network link descriptions", () => {
  assert.equal(formatLinkSpeed(10000), "10 Gbps");
  assert.equal(formatLinkSpeed(2500), "2.5 Gbps");
  assert.equal(formatLinkSpeed(866.7), "866.7 Mbps");
  assert.equal(describeNetworkLink({ connectionType: "Ethernet", linkSpeedMbps: 1000 }), "以太网 · 1 Gbps");
  assert.equal(describeNetworkLink({ connectionType: "Wi-Fi", linkSpeedMbps: 866.7, signalStrengthPercent: 78, rssiDbm: -61 }), "Wi-Fi · 866.7 Mbps · 信号 78%（-61 dBm）");
  assert.equal(describeNetworkLink({ connectionType: null, linkSpeedMbps: null, signalStrengthPercent: null }), null);
  assert.equal(describeNetworkLink(undefined), null);
});

test("unit boundary rounding never emits 1024.0 KB, 1000.0 Mbps, 1 小时 60 分, or negative remaining minutes", () => {
  assert.equal(formatBytes(1023.96 * 1024), "1.0 MB");
  assert.equal(formatRate(1023.96 * 1024), "1.0 MB/s");
  assert.equal(formatLinkSpeed(999.96), "1 Gbps");
  assert.equal(describeBattery({ observedAt, source: "x", chargePercent: 60, charging: true, timeRemainingMinutes: 119.6 }), "60% · 充电中 · 充满还需 2 小时 0 分");
  assert.equal(describeBattery({ observedAt, source: "x", chargePercent: 60, charging: false, externalPower: false, timeRemainingMinutes: -1 }), "60% · 放电中");
});

test("GPU engine and fan facts are described when the driver publishes them", () => {
  const rows = extraHardwareRows(latest({
    gpus: [{
      id: "gpu-0", name: "AMD Radeon RX 580", utilizationPercent: 21,
      memoryUsedBytes: 2 * 1024 ** 3, memoryTotalBytes: 8 * 1024 ** 3,
      engines: { overallPercent: 21.4, graphicsPercent: 18.2, mediaPercent: 4.6, computePercent: 0, dmaPercent: 3.1 },
      fanRpm: 1722, fanPercent: 50
    }]
  }), { cpuBaseFrequencyMHz: 2420 });
  const facts = Object.fromEntries(rows.map((row) => [row.label, row.value]));
  assert.equal(facts["标称主频"], "2.42 GHz 标称");
  assert.equal(facts["GPU 引擎"], "总 21% / 3D 18% / 媒体 5%（编解码合计） / 计算 0% / DMA 3%");
  assert.equal(facts["GPU 风扇"], "1722 RPM（50%）");
});

test("absent GPU engines and fans produce no rows rather than a placeholder", () => {
  const rows = extraHardwareRows(latest({
    gpus: [{ id: "gpu-0", name: "Apple M2", utilizationPercent: 4, memoryUsedBytes: 1, memoryTotalBytes: 0 }]
  }));
  const labels = rows.map((row) => row.label);
  assert.equal(labels.includes("GPU 引擎"), false);
  assert.equal(labels.includes("GPU 风扇"), false);
  assert.equal(labels.includes("标称主频"), false);
});

test("failed sensor backends are listed with the collector's own reason", () => {
  const rows = extraHardwareRows(latest({
    sensorBackends: [
      { id: "darwin-iokit", label: "IOKit GPU", ok: true },
      { id: "darwin-ioreport", label: "IOReport CPU 频率", ok: false, detail: "IOReport CPU states unavailable" }
    ]
  }));
  const facts = Object.fromEntries(rows.map((row) => [row.label, row.value]));
  assert.equal(facts["采集后端异常"], "IOReport CPU 频率：IOReport CPU states unavailable");
  assert.deepEqual(extraHardwareRows(latest({ sensorBackends: [{ id: "darwin-mach", label: "Mach", ok: true }] })), []);
});
