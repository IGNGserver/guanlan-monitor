import type { DeviceMetricKey, MachineProfile, MetricQuality } from "@dsc/shared";

/**
 * Why a metric has no value. The console used to print one flat list of keys,
 * which made every cause look like a collector bug: "this platform has no such
 * concept", "this machine has no such sensor" and "the platform has no public
 * interface for it" are three different facts and only one of them can be
 * fixed by changing the collector.
 */
export type UnavailableGroupId = "platform" | "machine" | "interface" | "pending";

export interface UnavailableMetricItem {
  key: DeviceMetricKey;
  label: string;
  /** Collected reason for this specific key, when the agent published one. */
  reason?: string;
}

export interface UnavailableGroup {
  id: UnavailableGroupId;
  label: string;
  items: UnavailableMetricItem[];
}

/** Metrics that describe something macOS genuinely does not model. */
const PLATFORM_CONCEPTS: ReadonlySet<DeviceMetricKey> = new Set<DeviceMetricKey>([
  "memoryCommitted",
  "storagePools",
  "fanTargetTemperature",
  "fanPwm"
]);

/** Metrics whose information exists in principle but has no public interface. */
const NO_PUBLIC_INTERFACE: ReadonlySet<DeviceMetricKey> = new Set<DeviceMetricKey>([
  "gpuEncode",
  "gpuDecode"
]);

/**
 * Metrics that only a physical sensor can provide. A virtual machine reports a
 * Mac model identifier and still has none of them, so the group label changes
 * with the machine profile.
 */
const HARDWARE_DEPENDENT: ReadonlySet<DeviceMetricKey> = new Set<DeviceMetricKey>([
  "cpuFrequency",
  "cpuTemperature",
  "gpuMemory",
  "gpuDriverInfo",
  "temperatureSources",
  "diskHealth",
  "fanRpm",
  "fanControl",
  "fanChannelState"
]);

const GROUP_ORDER: UnavailableGroupId[] = ["machine", "interface", "platform", "pending"];

function groupLabel(id: UnavailableGroupId, machine: MachineProfile | null | undefined): string {
  switch (id) {
    case "platform":
      return "平台无此语义";
    case "interface":
      return "平台无公开接口";
    case "machine":
      return machine?.virtualMachine ? "虚拟机无此硬件" : "本机无此硬件";
    default:
      return "采集待实现";
  }
}

function classify(key: DeviceMetricKey, quality: MetricQuality | undefined, machine: MachineProfile | null | undefined): UnavailableGroupId {
  // An explicit not_applicable is the agent telling us the platform has no
  // concept for this metric; it outranks the static table.
  if (quality?.state === "not_applicable" || PLATFORM_CONCEPTS.has(key)) return "platform";
  if (NO_PUBLIC_INTERFACE.has(key)) return "interface";
  if (HARDWARE_DEPENDENT.has(key)) return "machine";
  if (machine?.virtualMachine) return "machine";
  return "pending";
}

/**
 * Groups the device's unavailable metrics by cause, keeping the agent's own
 * reason on every item so the UI can show it on hover. Order is stable:
 * machine → interface → platform → pending. Empty groups are dropped.
 */
export type MetricKeyLabel = (key: DeviceMetricKey) => string;

export function groupUnavailableMetrics(
  keys: readonly DeviceMetricKey[] | undefined,
  quality?: Partial<Record<DeviceMetricKey, MetricQuality>> | null,
  machine?: MachineProfile | null,
  labelOf: MetricKeyLabel = (key) => key
): UnavailableGroup[] {
  if (!keys?.length) return [];
  const groups = new Map<UnavailableGroupId, UnavailableGroup>();
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    const metricQuality = quality?.[key];
    const id = classify(key, metricQuality, machine);
    const group = groups.get(id) ?? { id, label: groupLabel(id, machine), items: [] };
    group.items.push({ key, label: labelOf(key), reason: metricQuality?.reason });
    groups.set(id, group);
  }
  return GROUP_ORDER.filter((id) => groups.has(id)).map((id) => groups.get(id)!);
}

/** One plain sentence for `role="status"`, e.g. for screen readers. */
export function describeUnavailableGroups(groups: readonly UnavailableGroup[]): string {
  return groups.map((group) => `${group.label}：${group.items.map((item) => item.label).join("、")}`).join("；");
}
