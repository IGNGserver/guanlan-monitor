/**
 * 设备详情页固定布局的图表渲染表。
 *
 * 这里是「布局常量」和「真实数据」之间唯一的桥：`DEVICE_CHART_RENDERERS` 用
 * `Record<DeviceChartId, …>` 声明，因此常量里每加一张图表，typecheck 都会要求
 * 这里补上对应渲染器；反过来，常量里删掉的图表会让这里多出无用键而报错。
 * 布局与实现不会再悄悄脱节。
 *
 * 渲染器返回的是「磁贴数组」而不是单个节点：`perInstance` 图表要按硬件实例展开
 * 成 N 张同规格磁贴，没有实例时再退回设备汇总。页面只负责把每张磁贴塞进
 * `DashboardCell`，栅格跨度始终由布局常量决定。
 */
import React from "react";
import type { CpuMetricSeries, DeviceBlockKey, DeviceMetricKey, DeviceSummary, DiskMetricSeries, FanMetricSeries, GpuMetricSeries, MetricSeries, MetricsLatest, MetricsProvenance, NetworkMetricSeries, SamplePoint, StoragePoolMetricSeries, StoragePoolStats, TrafficCalendarMode, TrafficCalendarResponse } from "@dsc/shared";
import {
  CapacityList,
  NumberGrid,
  TimeSeriesChart,
  type CapacityRow,
  type ChartNumberItem,
  type ChartSeries,
  type ChartThreshold
} from "../charts";
import { metricTone, thresholdLines, type HealthThresholds, type ThresholdRule } from "../health";
import { ChartTile, DashboardCell, isChartAvailable } from "../dashboard";
import { SingleDeviceChartCell } from "./SingleDeviceChartCell";
import { RenderBoundary } from "../RenderBoundary";
import type { ChartSpanName, DashboardChartSpec, DashboardSectionSpec, DeviceChartId, DeviceSectionId } from "../dashboard";
import {
  UNAVAILABLE_METRIC_LABEL,
  describeNetworkIdentity,
  displayInstanceName,
  displayModelName,
  formatBytes,
  formatCapacitySummary,
  formatCount,
  formatDate,
  formatDeviceOs,
  formatDuration,
  formatGpuMemorySummary,
  formatPercent,
  formatReleaseChannel,
  formatTemperature,
  gpuMemoryLabel,
  limitSamplePoints
} from "../formatters";
import { useWorkspaceUi, type SettingsSection } from "../WorkspaceContext";
import { Button, CopyButton, Icon, StatusLabel } from "../ui";
import { TemperatureSourcesPanel, TrafficCalendar, TrafficCalendarControls, unavailablePoints } from "./shared";
import { clusterLabel, describeCluster, describeNetworkLink, extraHardwareRows } from "../hardwareFacts";

/** 一张磁贴的描述。字段与 `ChartTile` 的插槽一一对应。 */
export interface DeviceChartTile {
  /** React key；同一分区内必须唯一。 */
  key: string;
  /** 覆盖布局常量里的跨度；实例展开后需要收窄时使用。 */
  span?: ChartSpanName;
  /** 覆盖常量里的标题；实例磁贴会带上实例名。 */
  title?: string;
  subtitle?: string;
  /** 核心最新数值，直接突出显示在卡片头部 */
  heroStat?: string;
  /** 核心统计徽章（如 峰值 / 均值） */
  heroBadge?: string;
  /** 时间序列数据，`line` / `area` 与半屏详情里的时段统计都读它。 */
  series?: ChartSeries[];
  /** `capacity` 可视化的行：每行一条容量条，最满的排在最前。 */
  capacity?: CapacityRow[];
  numbers?: ChartNumberItem[];
  rows?: Array<{ label: string; value: string }>;
  /** `custom` 可视化时渲染的页面自带组件。 */
  node?: React.ReactNode;
  valueFormatter?: (value: number) => string;
  /** 钉住纵轴上界；百分比图表统一用 `PERCENT_TILE` 带上。 */
  maxValue?: number;
  /** 警告与严重阈值参考线，与状态标签同色。 */
  thresholds?: ChartThreshold[];
  controls?: React.ReactNode;
  /** 半屏详情里的「说明」键值行，用于把多段容量拆开显示，而不是挤成一句。 */
  facts?: Array<{ label: string; value: string }>;
  /** 半屏详情里的已采集硬件型号。 */
  models?: { label: string; items: Array<{ id: string; name: string; detail?: string }> };
  /** 有值时只渲染提示，不渲染图表体。 */
  emptyMessage?: string;
}

export interface DeviceChartContext {
  device: DeviceSummary;
  /** 按「启用实例」过滤后的 latest；容量汇总一律用它，避免把已关闭的硬盘算进来。 */
  filteredLatest: MetricsLatest | undefined;
  /** Response metadata beside `latest` (machine profile, metric provenance). */
  provenance?: MetricsProvenance | undefined;
  series: MetricSeries | undefined;
  unavailable: (key: DeviceMetricKey) => boolean;
  hasInstanceConfiguration: (block: DeviceBlockKey) => boolean;
  cpuInstances: CpuMetricSeries[];
  diskInstances: DiskMetricSeries[];
  /** 全部存储池实例（Proxmox 存储 / LVM / ZFS / 网络共享），不做实例筛选。 */
  storagePools: StoragePoolMetricSeries[];
  /** 存储池的最新观测，用于容量与状态。 */
  storagePoolLatest: StoragePoolStats[];
  networkInstances: NetworkMetricSeries[];
  gpuInstances: GpuMetricSeries[];
  fanInstances: FanMetricSeries[];
  visibleDiskInstances: DiskMetricSeries[];
  visibleNetworkInstances: NetworkMetricSeries[];
  visibleGpuInstances: GpuMetricSeries[];
  aggregates: {
    cpuUsage: SamplePoint[];
    diskUsedBytes: SamplePoint[];
    networkRx: SamplePoint[];
    networkTx: SamplePoint[];
    gpuUsage: SamplePoint[];
    gpuEncode: SamplePoint[];
    gpuDecode: SamplePoint[];
    gpuMemoryUsedBytes: SamplePoint[];
  };
  summaries: {
    memory: string;
    committed: string;
    pagefile: string;
    disk: string;
    gpuMemory: string;
  };
  modelItems: {
    cpu: Array<{ id: string; name: string; detail?: string }>;
    disk: Array<{ id: string; name: string; detail?: string }>;
    network: Array<{ id: string; name: string; detail?: string }>;
    gpu: Array<{ id: string; name: string; detail?: string }>;
  };
  traffic: {
    data: TrafficCalendarResponse | null;
    mode: TrafficCalendarMode;
    onModeChange: (mode: TrafficCalendarMode) => void;
    onShiftAnchor: (direction: -1 | 1) => void;
  };
  settingsSection: SettingsSection;
  openSettings: (section: SettingsSection) => void;
  canConfigureConnection: boolean;
  /** 用户在设置里调整的资源阈值；图表参考线与容量条刻度都读它。 */
  thresholds: HealthThresholds;
}

// Unit spellings come from `formatters.ts` so a table cell and the chart of the
// same metric can never disagree: `percent` rounds the way the directory now
// does, and a value that is not a number shows as a dash instead of "NaN%".
const percent = (value: number) => formatPercent(value);
const bytesPerSecond = (value: number) => `${formatBytes(value)}/s`;
const celsius = (value: number) => formatTemperature(value);
const megahertz = (value: number) => `${Math.round(value)} MHz`;
const revolutions = (value: number) => `${Math.round(value)} RPM`;
const plainCount = (value: number) => `${Math.round(value)}`;

/**
 * 百分比图表共用的片段。
 *
 * 占用率有天然上界，纵轴必须钉在 0–100%；否则 3% 的抖动会被自动缩放拉满整个
 * 绘图区，看起来像满载。
 */
const PERCENT_TILE = { valueFormatter: percent, maxValue: 100 };

const INSTANCE_BLOCK_LABELS: Record<DeviceBlockKey, string> = {
  cpu: "CPU",
  gpu: "显卡",
  memory: "内存",
  disk: "硬盘",
  network: "网卡",
  fan: "风扇"
};

/**
 * 一行容量条。总量非法时返回 null，由调用方决定是跳过还是给空态，
 * 而不是画一条 0% 的条让人以为是空盘。
 */
function capacityRow(key: string, label: string, used: number | null | undefined, total: number | null | undefined, rule: ThresholdRule | null, detail?: string): CapacityRow | null {
  if (typeof used !== "number" || typeof total !== "number" || !Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return null;
  const percentUsed = Math.min(100, Math.max(0, (used / total) * 100));
  return {
    key,
    label,
    detail,
    value: `${formatBytes(Math.max(0, used))} / ${formatBytes(total)}`,
    percent: percentUsed,
    tone: rule ? metricTone(percentUsed, rule) : "normal",
    marks: rule ?? undefined
  };
}

/**
 * 字节曲线的纵轴钉在总容量上，阈值按百分比换算成同一纵轴上的参考线：
 * 「离满还有多远」直接读得出来，而不是被自动缩放放大成满屏起伏。
 */
function capacityAxis(total: number | null | undefined, points: readonly SamplePoint[][], rule: ThresholdRule): Pick<DeviceChartTile, "maxValue" | "thresholds"> {
  if (typeof total !== "number" || !Number.isFinite(total) || total <= 0) return {};
  const observed = Math.max(0, ...points.flat().map((point) => point.value).filter(Number.isFinite));
  return {
    maxValue: Math.max(total, observed),
    thresholds: thresholdLines(rule).map((line) => ({ ...line, value: (total * line.value) / 100 }))
  };
}

const compact = <T,>(items: Array<T | null>): T[] => items.filter((item): item is T => item != null);

interface InstanceExpansion<T extends { id: string }> {
  instances: T[];
  block: DeviceBlockKey;
  label: (instance: T) => string;
  tile: (instance: T, label: string) => Omit<DeviceChartTile, "key">;
  /** 设备没有拆分出实例时退回的设备汇总磁贴。 */
  fallback?: () => Omit<DeviceChartTile, "key">;
}

/**
 * 把一张 `perInstance` 图表展开成实例磁贴。
 *
 * 三种情形与重构前一致：有实例就逐实例出图；实例被用户全部关闭时给出明确提示
 * 而不是画空图；设备本来就没有拆分实例时退回设备级汇总序列。
 */
function expandInstances<T extends { id: string }>(
  chart: DashboardChartSpec,
  context: DeviceChartContext,
  expansion: InstanceExpansion<T>
): DeviceChartTile[] {
  if (expansion.instances.length) {
    return expansion.instances.map((instance) => {
      const label = expansion.label(instance);
      const tile = expansion.tile(instance, label);
      return { ...tile, key: `${chart.id}:${instance.id}`, title: tile.title ?? `${label} · ${chart.title}` };
    });
  }
  if (context.hasInstanceConfiguration(expansion.block)) {
    return [{ key: `${chart.id}:disabled`, title: chart.title, emptyMessage: `当前已关闭全部${INSTANCE_BLOCK_LABELS[expansion.block]}实例` }];
  }
  if (expansion.fallback) {
    const tile = expansion.fallback();
    return [{ ...tile, key: `${chart.id}:device`, title: tile.title ?? `设备汇总 · ${chart.title}` }];
  }
  return [{ key: `${chart.id}:empty`, title: chart.title, emptyMessage: `尚未采集到${INSTANCE_BLOCK_LABELS[expansion.block]}实例` }];
}

function gpuLatestFor(context: DeviceChartContext, gpuId: string) {
  return context.filteredLatest?.gpus.find((item) => item.id === gpuId);
}

function gpuTemperatureSubtitle(gpu: GpuMetricSeries, hasPoints: boolean): string {
  if (hasPoints) {
    return gpu.temperatureSource === "cpuPackageShared"
      ? "集成显卡未暴露独立温度 · 使用 CPU 封装温度"
      : "GPU 传感器温度";
  }
  return gpu.integrated ? "未采集 CPU 封装温度" : "未检测到 GPU 温度传感器";
}

/** M3E 键值表。 */
export function ChartInfoRows({ rows, label }: { rows: Array<{ label: string; value: string }>; label: string }) {
  if (!rows.length) return <div className="m3e-chart-empty">暂无可展示的信息</div>;
  return (
    <dl className="chart-info-rows" aria-label={`${label}详情`}>
      {rows.map((row) => (
        <div className="chart-info-rows__row" key={row.label}>
          <dt>{row.label}</dt>
          <dd>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

type ChartRenderer = (chart: DashboardChartSpec, context: DeviceChartContext) => DeviceChartTile[];

function hardwareRows(context: DeviceChartContext): Array<{ label: string; value: string }> {
  const latest = context.filteredLatest;
  const packages = latest?.cpuPackages ?? [];
  const sumPositive = (values: Array<number | null | undefined>) => {
    const valid = values.filter((value): value is number => value != null && Number.isFinite(value) && value > 0);
    return valid.length ? valid.reduce((total, value) => total + value, 0) : null;
  };
  const coreSum = sumPositive(packages.map((cpu) => cpu.coreCount));
  const logicalSum = sumPositive(packages.map((cpu) => cpu.logicalCount));
  const l3Sum = sumPositive(packages.map((cpu) => cpu.l3CacheBytes));
  return [
    { label: "操作系统", value: formatDeviceOs(context.device.os) },
    { label: "设备 ID", value: context.device.deviceId },
    { label: "Agent 版本", value: context.device.agentVersion ? `v${context.device.agentVersion}` : "未知" },
    { label: "CPU 型号", value: packages.map((cpu) => `${cpu.socketIndex != null ? `Socket ${cpu.socketIndex} · ` : ""}${cpu.model || cpu.name}`).join("、") || "未采集" },
    { label: "运行时间", value: context.unavailable("systemOverview") ? UNAVAILABLE_METRIC_LABEL : formatDuration(latest?.system.uptimeSeconds) },
    { label: "CPU 核心 / 线程", value: coreSum == null && logicalSum == null ? "未采集" : `${formatCount(coreSum)} / ${formatCount(logicalSum)}` },
    { label: "L3 缓存", value: l3Sum != null ? formatBytes(l3Sum) : "未采集" },
    { label: "进程 / 系统线程 / 句柄", value: context.unavailable("systemOverview") ? UNAVAILABLE_METRIC_LABEL : `${formatCount(latest?.system.processCount)} / ${formatCount(latest?.system.threadCount)} / ${formatCount(latest?.system.handleCount)}` },
    { label: "内存容量", value: latest ? formatCapacitySummary(latest.memoryUsedBytes, latest.memoryTotalBytes, context.unavailable("memoryUsage")) : "未采集" },
    { label: "磁盘容量", value: latest ? formatCapacitySummary(latest.diskUsedBytes, latest.diskTotalBytes, context.unavailable("diskUsage")) : "未采集" },
    ...extraHardwareRows(latest, context.provenance)
  ];
}

function cpuFactItems(context: DeviceChartContext): ChartNumberItem[] {
  const latest = context.filteredLatest;
  const packages = latest?.cpuPackages ?? [];
  const system = latest?.system;
  const sum = (values: Array<number | null | undefined>) => {
    const valid = values.filter((value): value is number => value != null && Number.isFinite(value));
    return valid.length ? valid.reduce((total, value) => total + value, 0) : null;
  };
  const l3Sum = sum(packages.map((cpu) => cpu.l3CacheBytes));
  const overviewUnavailable = context.unavailable("systemOverview");
  return [
    { label: "运行时间", value: overviewUnavailable ? UNAVAILABLE_METRIC_LABEL : formatDuration(system?.uptimeSeconds) },
    { label: "物理核心", value: formatCount(sum(packages.map((cpu) => cpu.coreCount))) },
    { label: "逻辑线程", value: formatCount(sum(packages.map((cpu) => cpu.logicalCount))) },
    { label: "L3 缓存", value: l3Sum != null && l3Sum > 0 ? formatBytes(l3Sum) : "未采集" },
    { label: "系统线程", value: overviewUnavailable ? UNAVAILABLE_METRIC_LABEL : formatCount(system?.threadCount) },
    { label: "进程数", value: overviewUnavailable ? UNAVAILABLE_METRIC_LABEL : formatCount(system?.processCount) },
    { label: "句柄数", value: overviewUnavailable ? UNAVAILABLE_METRIC_LABEL : formatCount(system?.handleCount) },
    // Heterogeneous clusters only exist on some CPUs; nothing is shown otherwise.
    ...(packages.length === 1 ? packages[0].clusters ?? [] : []).map((cluster) => ({ label: clusterLabel(cluster.name), value: describeCluster(cluster) }))
  ];
}

function gpuCapacityTotals(context: DeviceChartContext): { used: number; total: number } {
  const gpus = context.filteredLatest?.gpus ?? [];
  return {
    used: gpus.reduce((total, gpu) => total + (Number.isFinite(gpu.memoryUsedBytes) ? gpu.memoryUsedBytes : 0), 0),
    total: gpus.reduce((total, gpu) => total + (Number.isFinite(gpu.memoryTotalBytes) ? gpu.memoryTotalBytes : 0), 0)
  };
}

/** 内存三项容量各占一行；`compute-memory-capacity` 的环形图已画出物理内存，只取后两行。 */
function memoryFacts(context: DeviceChartContext): Array<{ label: string; value: string }> {
  return [
    { label: "物理内存", value: context.summaries.memory },
    { label: "已提交", value: context.summaries.committed },
    { label: "页面文件", value: context.summaries.pagefile }
  ];
}

function diskIdentityFacts(disk: DiskMetricSeries): Array<{ label: string; value: string }> {
  return [
    disk.mountPoint ? { label: "挂载点", value: disk.mountPoint } : null,
    disk.filesystem ? { label: "文件系统", value: disk.filesystem } : null
  ].filter((fact): fact is { label: string; value: string } => fact != null);
}

/**
 * 存储池的类型名。类型来自采集端：Proxmox 存储类型、LVM/ZFS 拓扑与挂载文件系统。
 */
function storagePoolKindLabel(kind: StoragePoolMetricSeries["kind"]): string {
  switch (kind) {
    case "lvmthin": return "LVM 精简池";
    case "lvm": return "LVM 卷";
    case "zfs": return "ZFS 池";
    case "btrfs": return "Btrfs";
    case "dir": return "目录存储";
    case "nfs": return "NFS 共享";
    case "cifs": return "SMB 共享";
    case "pbs": return "Proxmox 备份";
    case "filesystem": return "挂载文件系统";
    default: return "存储池";
  }
}

/** Proxmox 的 content 字段（images/rootdir/backup/iso…）翻成用途说明。 */
function storagePoolContentLabel(content: string[]): string {
  const labels = content.map((entry) => {
    switch (entry) {
      case "images": return "虚拟机磁盘";
      case "rootdir": return "容器根目录";
      case "backup": return "备份";
      case "iso": return "安装镜像";
      case "vztmpl": return "容器模板";
      case "snippets": return "片段文件";
      default: return entry;
    }
  });
  return labels.join(" · ");
}

function lastPointValue(points: SamplePoint[] | undefined): number | undefined {
  const point = points?.length ? points[points.length - 1] : undefined;
  return point && Number.isFinite(point.value) ? point.value : undefined;
}

function storagePoolFacts(pool: StoragePoolMetricSeries, latest: StoragePoolStats | undefined, unavailable: boolean): Array<{ label: string; value: string }> {
  const facts: Array<{ label: string; value: string } | null> = [
    { label: "类型", value: storagePoolKindLabel(pool.kind) },
    pool.node ? { label: "节点", value: pool.node } : null,
    latest?.mountPoint ? { label: "挂载点", value: latest.mountPoint } : null,
    latest?.device ? { label: "设备", value: latest.device } : null,
    latest?.volumeGroup ? { label: "卷组", value: latest.volumeGroup } : null,
    latest?.thinPool ? { label: "精简池", value: latest.thinPool } : null,
    latest?.physicalDevices?.length ? { label: "所在磁盘", value: latest.physicalDevices.join("、") } : null,
    latest?.content?.length ? { label: "用途", value: storagePoolContentLabel(latest.content) } : null,
    latest?.dataPercent != null ? { label: "精简池分配", value: formatPercent(latest.dataPercent) } : null,
    latest?.metadataPercent != null ? { label: "精简池元数据", value: formatPercent(latest.metadataPercent) } : null,
    latest?.shared ? { label: "共享", value: "是（多节点共用）" } : null,
    latest?.health ? { label: "健康", value: latest.health } : null,
    {
      label: "容量",
      value: formatCapacitySummary(
        latest?.usedBytes ?? lastPointValue(pool.usedBytes),
        latest?.totalBytes ?? lastPointValue(pool.totalBytes),
        unavailable
      )
    }
  ];
  return facts.filter((fact): fact is { label: string; value: string } => fact != null);
}

/** 每块磁盘一行容量条；`overview` 与 `storage` 两个选项卡共用。 */
function diskPartitionsTile(chart: DashboardChartSpec, context: DeviceChartContext): DeviceChartTile {
  const latest = context.filteredLatest;
  if (context.unavailable("diskUsage")) return { key: chart.id, emptyMessage: UNAVAILABLE_METRIC_LABEL };
  const disks = latest?.disks ?? [];
  const rows = compact(disks.map((disk) => capacityRow(
    disk.id,
    displayModelName(disk.model, disk.name, "磁盘"),
    disk.usedBytes,
    disk.totalBytes,
    context.thresholds.disk,
    [disk.mountPoint, disk.filesystem].filter(Boolean).join(" · ") || undefined
  )));
  // A device that reports only a total keeps one row for it.
  const fallback = rows.length ? rows : compact([capacityRow("disk", "全部磁盘", latest?.diskUsedBytes, latest?.diskTotalBytes, context.thresholds.disk)]);
  return {
    key: chart.id,
    subtitle: context.summaries.disk,
    capacity: fallback,
    emptyMessage: fallback.length ? undefined : "尚未采集到磁盘容量"
  };
}

/**
 * 布局常量里每个图表 id 的渲染器。
 *
 * 键集合必须与 `DEVICE_DASHBOARD` 完全一致：多一个键或少一个键都会让
 * `Record<DeviceChartId, ChartRenderer>` 编译失败。
 */
export const DEVICE_CHART_RENDERERS: Record<DeviceChartId, ChartRenderer> = {
  "overview-cpu-average": (chart, context) => {
    const points = context.aggregates.cpuUsage;
    const latestVal = points.length ? points[points.length - 1].value : undefined;
    const maxVal = points.length ? Math.max(...points.map((p) => p.value).filter(Number.isFinite)) : undefined;
    return [{
      key: chart.id,
      heroStat: latestVal != null ? formatPercent(latestVal) : undefined,
      heroBadge: maxVal != null ? `峰值 ${formatPercent(maxVal)}` : undefined,
      subtitle: `全部 ${context.cpuInstances.length} 个 CPU 实例的平均值`,
      series: [{ label: "全部 CPU 平均", points: context.aggregates.cpuUsage }],
      ...PERCENT_TILE,
      thresholds: thresholdLines(context.thresholds.cpu),
      models: { label: "已采集 CPU 型号", items: context.modelItems.cpu }
    }];
  },

  "overview-memory": (chart, context) => {
    const usedBytes = context.filteredLatest?.memoryUsedBytes;
    const totalBytes = context.filteredLatest?.memoryTotalBytes;
    const pct = usedBytes != null && totalBytes ? Math.round((usedBytes / totalBytes) * 100) : null;
    return [{
      key: chart.id,
      heroStat: usedBytes != null ? formatBytes(usedBytes) : undefined,
      heroBadge: pct != null ? `${pct}% 占用` : undefined,
      facts: memoryFacts(context),
      series: [
        { label: "已用物理内存", points: unavailablePoints(context.series?.memoryUsedBytes ?? [], context.unavailable("memoryUsage")), valueFormatter: formatBytes },
        { label: "已提交", points: unavailablePoints(context.series?.memoryCommittedBytes ?? [], context.unavailable("memoryCommitted")), valueFormatter: formatBytes }
      ],
      valueFormatter: formatBytes,
      ...capacityAxis(
        totalBytes,
        [
          context.series?.memoryUsedBytes ?? [],
          context.series?.memoryCommittedBytes ?? []
        ],
        context.thresholds.memory
      )
    }];
  },

  "overview-disk-total": (chart, context) => {
    const usedBytes = context.filteredLatest?.diskUsedBytes;
    const totalBytes = context.filteredLatest?.diskTotalBytes;
    const pct = usedBytes != null && totalBytes ? Math.round((usedBytes / totalBytes) * 100) : null;
    return [{
      key: chart.id,
      heroStat: usedBytes != null ? formatBytes(usedBytes) : undefined,
      heroBadge: pct != null ? `${pct}% 已用` : undefined,
      subtitle: `全部 ${context.diskInstances.length} 个硬盘实例的总量`,
      facts: [{ label: "容量", value: context.summaries.disk }],
      series: [{ label: "全部硬盘总已用", points: context.aggregates.diskUsedBytes, valueFormatter: formatBytes }],
      valueFormatter: formatBytes,
      ...capacityAxis(totalBytes, [context.aggregates.diskUsedBytes], context.thresholds.disk),
      models: { label: "已采集硬盘型号", items: context.modelItems.disk }
    }];
  },

  "overview-network-average": (chart, context) => {
    const unavailable = context.unavailable("networkRxRate") || context.unavailable("networkTxRate");
    const rxPoints = context.aggregates.networkRx;
    const txPoints = context.aggregates.networkTx;
    const lastRx = rxPoints.length ? rxPoints[rxPoints.length - 1].value : undefined;
    const lastTx = txPoints.length ? txPoints[txPoints.length - 1].value : undefined;
    return [{
      key: chart.id,
      heroStat: lastRx != null && lastTx != null ? `↓ ${bytesPerSecond(lastRx)} · ↑ ${bytesPerSecond(lastTx)}` : undefined,
      subtitle: unavailable ? UNAVAILABLE_METRIC_LABEL : `全部 ${context.networkInstances.length} 个网卡实例的平均值`,
      series: [
        { label: "平均接收 (Rx)", points: context.aggregates.networkRx, valueFormatter: bytesPerSecond },
        { label: "平均发送 (Tx)", points: context.aggregates.networkTx, valueFormatter: bytesPerSecond }
      ],
      valueFormatter: bytesPerSecond,
      models: { label: "已采集网卡型号", items: context.modelItems.network }
    }];
  },

  "overview-capacity-memory": (chart, context) => {
    const latest = context.filteredLatest;
    const gpu = gpuCapacityTotals(context);
    const rows = compact([
      context.unavailable("memoryUsage") ? null : capacityRow("memory", "物理内存", latest?.memoryUsedBytes, latest?.memoryTotalBytes, context.thresholds.memory),
      context.unavailable("memoryCommitted") ? null : capacityRow("committed", "已提交", latest?.memoryCommittedBytes, latest ? latest.memoryCommitLimitBytes || latest.memoryTotalBytes + latest.swapTotalBytes : null, null, "提交上限含页面文件"),
      context.unavailable("swapUsage") ? null : capacityRow("swap", "页面文件", latest?.swapUsedBytes, latest?.swapTotalBytes, null),
      context.unavailable("gpuMemory") ? null : capacityRow("gpu", gpuMemoryLabel(latest?.gpus[0]?.memoryKind), gpu.used, gpu.total, null)
    ]);
    return [{
      key: chart.id,
      capacity: rows,
      emptyMessage: rows.length ? undefined : "尚未采集到内存容量"
    }];
  },

  "overview-capacity-disk": (chart, context) => [diskPartitionsTile(chart, context)],

  "storage-disk-capacity-donut": (chart, context) => [diskPartitionsTile(chart, context)],

  "device-hardware-system": (chart, context) => [{
    key: chart.id,
    rows: hardwareRows(context),
    controls: <CopyButton text={context.device.deviceId} label="复制设备 ID" />
  }],

  "device-agent-status": (chart, context) => [{
    key: chart.id,
    subtitle: context.device.status === "online" ? "在线" : "离线",
    node: (
      <div className="chart-agent-note">
        <div className="chart-agent-note__status">
          <StatusLabel state={context.device.status === "online" ? "online" : "offline"} />
          <span>Agent {context.device.agentVersion ? `v${context.device.agentVersion}` : "版本未知"}</span>
          <span>{formatReleaseChannel(context.device.agentChannel)}通道</span>
        </div>
        <p>设备状态和遥测均由中枢提供，本页面不直接读取本机采集状态；未上传或中枢离线时，数据会与其他设备一样不完整。</p>
        <Button variant="quiet" onClick={() => context.openSettings(context.settingsSection)}>
          查看连接设置
          <Icon name="arrow" size={15} />
        </Button>
      </div>
    )
  }],

  "compute-cpu-facts": (chart, context) => [{
    key: chart.id,
    subtitle: context.cpuInstances.length ? `${context.filteredLatest?.cpuPackages.length ?? 0} 个 CPU 实例` : "CPU 实例未采集",
    numbers: cpuFactItems(context)
  }],

  "compute-cpu-usage": (chart, context) => expandInstances(chart, context, {
    instances: context.cpuInstances,
    block: "cpu",
    label: (cpu) => `${cpu.socketIndex != null ? `Socket ${cpu.socketIndex}` : cpu.id} · ${displayModelName(cpu.model, cpu.name, "CPU")}`,
    tile: (cpu, label) => {
      const lastUsage = cpu.usagePercent.length ? cpu.usagePercent[cpu.usagePercent.length - 1].value : undefined;
      return {
        subtitle: `${cpu.coreCount ?? "未知"} 核 · ${cpu.logicalCount ?? "未知"} 线程`,
        heroStat: lastUsage != null ? formatPercent(lastUsage) : undefined,
        series: [{ label: `${label} 使用率`, points: unavailablePoints(cpu.usagePercent, context.unavailable("cpuUsage")) }],
        ...PERCENT_TILE,
        thresholds: thresholdLines(context.thresholds.cpu)
      };
    },
    fallback: () => ({
      subtitle: "未拆分出独立 CPU 实例",
      series: [{ label: "CPU 占用", points: unavailablePoints(context.series?.cpuUsagePercent ?? [], context.unavailable("cpuUsage")) }],
      ...PERCENT_TILE,
      thresholds: thresholdLines(context.thresholds.cpu)
    })
  }),

  "compute-cpu-frequency": (chart, context) => expandInstances(chart, context, {
    instances: context.cpuInstances,
    block: "cpu",
    label: (cpu) => `${cpu.socketIndex != null ? `Socket ${cpu.socketIndex}` : cpu.id} · ${displayModelName(cpu.model, cpu.name, "CPU")}`,
    tile: (cpu, label) => ({
      subtitle: "实时有效频率",
      series: [{ label: `${label} 频率`, points: unavailablePoints(cpu.frequencyMHz, context.unavailable("cpuFrequency")), valueFormatter: megahertz }],
      valueFormatter: megahertz
    }),
    fallback: () => ({
      subtitle: "未拆分出独立 CPU 实例",
      series: [{ label: "CPU 频率", points: unavailablePoints(context.series?.cpuFrequencyMHz ?? [], context.unavailable("cpuFrequency")), valueFormatter: megahertz }],
      valueFormatter: megahertz
    })
  }),

  "compute-cpu-temperature": (chart, context) => expandInstances(chart, context, {
    instances: context.cpuInstances,
    block: "cpu",
    label: (cpu) => `${cpu.socketIndex != null ? `Socket ${cpu.socketIndex}` : cpu.id} · ${displayModelName(cpu.model, cpu.name, "CPU")}`,
    tile: (cpu, label) => {
      const points = cpu.temperatureC.length || context.cpuInstances.length > 1
        ? cpu.temperatureC
        : context.series?.cpuTemperatureC ?? [];
      const lastTemp = points.length ? points[points.length - 1].value : undefined;
      return {
        subtitle: "CPU Package / Core",
        heroStat: lastTemp != null ? celsius(lastTemp) : undefined,
        series: [{ label: `${label} 温度`, points: unavailablePoints(points, context.unavailable("cpuTemperature")), valueFormatter: celsius }],
        valueFormatter: celsius,
        emptyMessage: context.unavailable("cpuTemperature") ? UNAVAILABLE_METRIC_LABEL : points.length ? undefined : "等待 CPU Package/Core 温度传感器"
      };
    },
    fallback: () => ({
      subtitle: "未拆分出独立 CPU 实例",
      series: [{ label: "CPU 温度", points: unavailablePoints(context.series?.cpuTemperatureC ?? [], context.unavailable("cpuTemperature")), valueFormatter: celsius }],
      valueFormatter: celsius
    })
  }),

  "compute-memory": (chart, context) => [{
    key: chart.id,
    facts: memoryFacts(context),
    series: [
      { label: "已用物理内存", points: unavailablePoints(context.series?.memoryUsedBytes ?? [], context.unavailable("memoryUsage")), valueFormatter: formatBytes },
      { label: "已提交", points: unavailablePoints(context.series?.memoryCommittedBytes ?? [], context.unavailable("memoryCommitted")), valueFormatter: formatBytes },
      { label: "缓存", points: unavailablePoints(context.series?.memoryCachedBytes ?? [], context.unavailable("memoryCached")), valueFormatter: formatBytes },
      { label: "页面文件实际使用", points: unavailablePoints(context.series?.swapUsedBytes ?? [], context.unavailable("swapUsage")), valueFormatter: formatBytes }
    ],
    valueFormatter: formatBytes
  }],

  "compute-memory-capacity": (chart, context) => {
    const latest = context.filteredLatest;
    const rows = compact([
      context.unavailable("memoryUsage") ? null : capacityRow("memory", "物理内存", latest?.memoryUsedBytes, latest?.memoryTotalBytes, context.thresholds.memory),
      context.unavailable("memoryCommitted") ? null : capacityRow("committed", "已提交", latest?.memoryCommittedBytes, latest ? latest.memoryCommitLimitBytes || latest.memoryTotalBytes + latest.swapTotalBytes : null, null, "提交上限含页面文件"),
      context.unavailable("swapUsage") ? null : capacityRow("swap", "页面文件", latest?.swapUsedBytes, latest?.swapTotalBytes, null)
    ]);
    return [{
      key: chart.id,
      capacity: rows,
      emptyMessage: rows.length ? undefined : "尚未采集到内存容量"
    }];
  },

  "compute-system": (chart, context) => [{
    key: chart.id,
    series: [
      { label: "线程数", points: unavailablePoints(context.series?.systemThreadCount ?? [], context.unavailable("systemOverview")) },
      { label: "进程数", points: unavailablePoints(context.series?.systemProcessCount ?? [], context.unavailable("systemOverview")) },
      { label: "句柄数", points: unavailablePoints(context.series?.systemHandleCount ?? [], context.unavailable("systemOverview")) }
    ],
    valueFormatter: plainCount
  }],

  "storage-traffic-calendar": (chart, context) => {
    const data = context.traffic.data;
    return [{
      key: chart.id,
      subtitle: data
        ? `${data.title} · ${formatDate(data.rangeStart)} 至 ${formatDate(data.rangeEnd)}`
        : "尚未收到流量统计",
      controls: (
        <TrafficCalendarControls
          mode={context.traffic.mode}
          onModeChange={context.traffic.onModeChange}
          onShiftAnchor={context.traffic.onShiftAnchor}
        />
      ),
      node: <TrafficCalendar data={data} />
    }];
  },

  "storage-network-throughput": (chart, context) => expandInstances(chart, context, {
    instances: context.visibleNetworkInstances,
    block: "network",
    label: (network) => displayModelName(network.model, network.name, "网卡"),
    tile: (network) => {
      const lastRx = network.rxBytesPerSec.length ? network.rxBytesPerSec[network.rxBytesPerSec.length - 1].value : undefined;
      const lastTx = network.txBytesPerSec.length ? network.txBytesPerSec[network.txBytesPerSec.length - 1].value : undefined;
      return {
        subtitle: [describeNetworkIdentity(network), describeNetworkLink(context.filteredLatest?.networkInterfaces.find((item) => item.id === network.id))].filter(Boolean).join(" · ") || "独立网卡实例",
        heroStat: lastRx != null && lastTx != null ? `↓ ${bytesPerSecond(lastRx)} · ↑ ${bytesPerSecond(lastTx)}` : undefined,
        series: [
          { label: "接收 (Rx)", points: unavailablePoints(network.rxBytesPerSec, context.unavailable("networkRxRate")), valueFormatter: bytesPerSecond },
          { label: "发送 (Tx)", points: unavailablePoints(network.txBytesPerSec, context.unavailable("networkTxRate")), valueFormatter: bytesPerSecond }
        ],
        valueFormatter: bytesPerSecond
      };
    },
    fallback: () => ({
      series: [
        { label: "接收 (Rx)", points: unavailablePoints(context.series?.networkRxBytesPerSec ?? [], context.unavailable("networkRxRate")), valueFormatter: bytesPerSecond },
        { label: "发送 (Tx)", points: unavailablePoints(context.series?.networkTxBytesPerSec ?? [], context.unavailable("networkTxRate")), valueFormatter: bytesPerSecond }
      ],
      valueFormatter: bytesPerSecond
    })
  }),

  "storage-disk-capacity": (chart, context) => expandInstances(chart, context, {
    instances: context.visibleDiskInstances,
    block: "disk",
    label: (disk) => displayModelName(disk.model, disk.name, "磁盘"),
    tile: (disk) => {
      const diskLatest = context.filteredLatest?.disks.find((item) => item.id === disk.id);
      return {
        facts: [
          ...diskIdentityFacts(disk),
          { label: "容量", value: formatCapacitySummary(diskLatest?.usedBytes, diskLatest?.totalBytes, context.unavailable("diskUsage")) }
        ],
        series: [{ label: "已用容量", points: unavailablePoints(disk.usedBytes, context.unavailable("diskUsage")), valueFormatter: formatBytes }],
        valueFormatter: formatBytes,
        ...capacityAxis(diskLatest?.totalBytes, [disk.usedBytes], context.thresholds.disk)
      };
    },
    fallback: () => ({
      facts: [{ label: "容量", value: context.summaries.disk }],
      series: [{ label: "已用容量", points: unavailablePoints(context.series?.diskUsedBytes ?? [], context.unavailable("diskUsage")), valueFormatter: formatBytes }],
      valueFormatter: formatBytes
    })
  }),

  "storage-disk-io": (chart, context) => expandInstances(chart, context, {
    instances: context.visibleDiskInstances,
    block: "disk",
    label: (disk) => displayModelName(disk.model, disk.name, "磁盘"),
    tile: (disk) => {
      const lastRead = disk.readBytesPerSec.length ? disk.readBytesPerSec[disk.readBytesPerSec.length - 1].value : undefined;
      const lastWrite = disk.writeBytesPerSec.length ? disk.writeBytesPerSec[disk.writeBytesPerSec.length - 1].value : undefined;
      return {
        facts: diskIdentityFacts(disk),
        heroStat: lastRead != null && lastWrite != null ? `读 ${bytesPerSecond(lastRead)} · 写 ${bytesPerSecond(lastWrite)}` : undefined,
        series: [
          { label: "读取", points: unavailablePoints(disk.readBytesPerSec, context.unavailable("diskRead")), valueFormatter: bytesPerSecond },
          { label: "写入", points: unavailablePoints(disk.writeBytesPerSec, context.unavailable("diskWrite")), valueFormatter: bytesPerSecond }
        ],
        valueFormatter: bytesPerSecond
      };
    },
    fallback: () => ({
      series: [
        { label: "读取", points: unavailablePoints(context.series?.diskReadBytesPerSec ?? [], context.unavailable("diskRead")), valueFormatter: bytesPerSecond },
        { label: "写入", points: unavailablePoints(context.series?.diskWriteBytesPerSec ?? [], context.unavailable("diskWrite")), valueFormatter: bytesPerSecond }
      ],
      valueFormatter: bytesPerSecond
    })
  }),

  "storage-pool-capacity": (chart, context) => {
    if (!context.storagePools.length) {
      return [{
        key: `${chart.id}:empty`,
        title: chart.title,
        emptyMessage: "未检测到存储池；Proxmox 存储、LVM 精简池、ZFS 池与网络共享会显示在这里"
      }];
    }
    const unavailable = context.unavailable("storagePools");
    const rows: CapacityRow[] = [];
    const facts: Array<{ label: string; value: string }> = [];
    for (const pool of context.storagePools) {
      const latest = context.storagePoolLatest.find((item) => item.id === pool.id);
      const total = latest?.totalBytes ?? lastPointValue(pool.totalBytes) ?? 0;
      const used = latest?.usedBytes ?? lastPointValue(pool.usedBytes) ?? 0;
      const active = (latest?.active ?? pool.active) && (latest?.enabled ?? true);
      const detail = `${storagePoolKindLabel(pool.kind)}${latest?.shared ? " · 共享存储" : ""}`;
      facts.push({ label: pool.name, value: active ? storagePoolFacts(pool, latest, unavailable).map((fact) => `${fact.label} ${fact.value}`).join(" · ") : "该存储在当前节点未启用" });
      // A storage listed by Proxmox but not active on this node reports a zero
      // capacity; an empty bar would read as an empty pool.
      const row = active && !unavailable ? capacityRow(pool.id, pool.name, used, total, context.thresholds.disk, detail) : null;
      rows.push(row ?? { key: pool.id, label: pool.name, detail: `${detail} · 当前节点未启用`, value: "—", percent: null });
    }
    return [{
      key: chart.id,
      subtitle: `${context.storagePools.length} 个存储池`,
      capacity: rows,
      facts
    }];
  },

  "storage-pool-usage": (chart, context) => {
    const activePools = context.storagePools.filter((pool) => pool.active);
    if (!activePools.length) {
      return [{
        key: `${chart.id}:empty`,
        title: chart.title,
        emptyMessage: "未检测到启用的存储池"
      }];
    }
    return [{
      key: chart.id,
      subtitle: `${activePools.length} 个启用存储池的使用率`,
      series: activePools.map((pool) => ({
        label: pool.name,
        points: pool.usagePercent,
        valueFormatter: percent
      })),
      ...PERCENT_TILE,
      thresholds: thresholdLines(context.thresholds.disk)
    }];
  },

  "gpu-load": (chart, context) => {
    if (!context.visibleGpuInstances.length && !context.gpuInstances.length) {
      return [{
        key: `${chart.id}:none`,
        title: chart.title,
        emptyMessage: "未检测到独立显卡或 GPU 实例"
      }];
    }
    return expandInstances(chart, context, {
      instances: context.visibleGpuInstances,
      block: "gpu",
      label: (gpu) => displayInstanceName(gpu.name, "GPU"),
      tile: (gpu) => {
        const lastUsage = gpu.usagePercent.length ? gpu.usagePercent[gpu.usagePercent.length - 1].value : undefined;
        return {
          subtitle: "GPU 核心引擎",
          heroStat: lastUsage != null ? formatPercent(lastUsage) : undefined,
          series: [{ label: "核心", points: gpu.usagePercent }],
          ...PERCENT_TILE,
          thresholds: thresholdLines(context.thresholds.gpu)
        };
      },
      fallback: () => ({
        subtitle: "GPU 核心引擎",
        series: [{ label: "GPU 核心", points: context.series?.gpuUsagePercent ?? [] }],
        ...PERCENT_TILE
      })
    });
  },

  "gpu-encode": (chart, context) => expandInstances(chart, context, {
    instances: context.visibleGpuInstances,
    block: "gpu",
    label: (gpu) => displayInstanceName(gpu.name, "GPU"),
    tile: (gpu) => ({
      subtitle: "视频编码引擎",
      span: "quarter",
      series: [{ label: "编码", points: gpu.encodePercent }],
      ...PERCENT_TILE
    }),
    fallback: () => ({
      subtitle: "视频编码引擎",
      series: [{ label: "GPU 编码", points: context.series?.gpuEncodePercent ?? [] }],
      ...PERCENT_TILE
    })
  }),

  "gpu-decode": (chart, context) => expandInstances(chart, context, {
    instances: context.visibleGpuInstances,
    block: "gpu",
    label: (gpu) => displayInstanceName(gpu.name, "GPU"),
    tile: (gpu) => ({
      subtitle: "视频解码引擎",
      span: "quarter",
      series: [{ label: "解码", points: gpu.decodePercent }],
      ...PERCENT_TILE
    }),
    fallback: () => ({
      subtitle: "视频解码引擎",
      series: [{ label: "GPU 解码", points: context.series?.gpuDecodePercent ?? [] }],
      ...PERCENT_TILE
    })
  }),

  "gpu-frequency": (chart, context) => expandInstances(chart, context, {
    instances: context.visibleGpuInstances,
    block: "gpu",
    label: (gpu) => displayInstanceName(gpu.name, "GPU"),
    tile: (gpu) => ({
      subtitle: "GPU 核心时钟",
      series: [{ label: "频率", points: gpu.frequencyMHz, valueFormatter: megahertz }],
      valueFormatter: megahertz
    }),
    fallback: () => ({
      subtitle: "GPU 核心时钟",
      series: [{ label: "GPU 频率", points: context.series?.gpuFrequencyMHz ?? [], valueFormatter: megahertz }],
      valueFormatter: megahertz
    })
  }),

  "gpu-memory": (chart, context) => {
    if (!context.visibleGpuInstances.length && !context.gpuInstances.length) {
      return [{
        key: `${chart.id}:none`,
        title: chart.title,
        emptyMessage: "未检测到独立显卡或显存设备"
      }];
    }
    return expandInstances(chart, context, {
      instances: context.visibleGpuInstances,
      block: "gpu",
      label: (gpu) => displayInstanceName(gpu.name, "GPU"),
      tile: (gpu) => {
        const latest = gpuLatestFor(context, gpu.id);
        const memoryLabel = gpuMemoryLabel(latest?.memoryKind ?? gpu.memoryKind);
        const lastMem = gpu.memoryUsedBytes.length ? gpu.memoryUsedBytes[gpu.memoryUsedBytes.length - 1].value : undefined;
        return {
          title: `${displayInstanceName(gpu.name, "GPU")} · ${memoryLabel}已用容量`,
          subtitle: latest ? formatGpuMemorySummary([latest]) : "容量暂无",
          heroStat: lastMem != null ? formatBytes(lastMem) : undefined,
          series: [{ label: `${memoryLabel}已用`, points: gpu.memoryUsedBytes, valueFormatter: formatBytes }],
          valueFormatter: formatBytes
        };
      },
      fallback: () => ({
        subtitle: context.summaries.gpuMemory,
        series: [{ label: "GPU 内存已用", points: context.series?.gpuMemoryUsedBytes ?? [], valueFormatter: formatBytes }],
        valueFormatter: formatBytes
      })
    });
  },

  "gpu-temperature": (chart, context) => expandInstances(chart, context, {
    instances: context.visibleGpuInstances,
    block: "gpu",
    label: (gpu) => displayInstanceName(gpu.name, "GPU"),
    tile: (gpu) => {
      const points = gpu.temperatureC ?? [];
      return {
        subtitle: gpuTemperatureSubtitle(gpu, points.length > 0),
        series: [{ label: "温度", points, valueFormatter: celsius }],
        valueFormatter: celsius,
        emptyMessage: points.length ? undefined : gpu.integrated ? "未采集 CPU 封装温度" : "未检测到 GPU 温度传感器"
      };
    },
    fallback: () => ({
      subtitle: "GPU 设备汇总",
      series: [{ label: "温度", points: context.series?.gpuTemperatureC ?? [], valueFormatter: celsius }],
      valueFormatter: celsius,
      emptyMessage: "等待 GPU 温度传感器"
    })
  }),

  "gpu-driver": (chart, context) => expandInstances(chart, context, {
    instances: context.visibleGpuInstances,
    block: "gpu",
    label: (gpu) => displayInstanceName(gpu.name, "GPU"),
    tile: (gpu, label) => {
      const latest = gpuLatestFor(context, gpu.id);
      return {
        subtitle: "适配器与驱动版本",
        rows: [
          { label: "适配器", value: label },
          { label: "驱动版本", value: latest?.driverVersion || "未报告" },
          { label: "显存类型", value: gpuMemoryLabel(latest?.memoryKind ?? gpu.memoryKind) },
          { label: "媒体引擎", value: latest?.engines?.mediaPercent != null ? `${latest.engines.mediaPercent.toFixed(0)}%（编解码合计）` : "未报告" },
          { label: "GPU 风扇", value: latest?.fanRpm != null && latest.fanRpm > 0 ? `${Math.round(latest.fanRpm)} RPM` : "未报告" }
        ]
      };
    },
    fallback: () => ({
      subtitle: "全部 GPU 适配器",
      rows: (context.filteredLatest?.gpus ?? []).map((item) => ({ label: item.name, value: item.driverVersion || "未报告" }))
    })
  }),

  "gpu-temperature-sources": (chart, context) => [{
    key: chart.id,
    subtitle: `${context.filteredLatest?.temperatureSensors.length ?? 0} 个温度源`,
    node: (
      <TemperatureSourcesPanel
        sensors={context.filteredLatest?.temperatureSensors ?? []}
        series={context.series?.temperatureSensors ?? []}
      />
    )
  }],

  "fan-rpm": (chart, context) => {
    if (!context.fanInstances.length) {
      return [{ key: chart.id, title: chart.title, emptyMessage: "尚未收到风扇样本；设备可能采用被动散热或未开放风扇传感器接口。" }];
    }
    return context.fanInstances.map((fan) => {
      const fanLatest = context.filteredLatest?.fans.find((item) => item.id === fan.id);
      const currentRpm = fanLatest && fanLatest.rpmStatus !== "disabled" && fanLatest.rpmStatus !== "unavailable"
        ? fanLatest.rpm : null;
      const lastPoint = fan.rpm[fan.rpm.length - 1];
      const rpmLabel = fanLatest?.rpmStatus === "disabled" ? "转速采集已关闭"
        : currentRpm != null ? `最新观测 ${Math.round(currentRpm)} RPM${context.filteredLatest?.hardwareSampledAt ? `（${formatDate(context.filteredLatest.hardwareSampledAt)}）` : ""}`
        : lastPoint ? `当前值未知 · 上次 ${Math.round(lastPoint.value)} RPM（${formatDate(lastPoint.timestamp)}）` : "当前值未知";
      const displayRpm = currentRpm ?? (lastPoint ? lastPoint.value : null);
      return {
        key: `${chart.id}:${fan.id}`,
        title: `${fan.name} · ${chart.title}`,
        facts: [
          { label: "接口", value: fan.interface || "风扇接口" },
          { label: "转速", value: rpmLabel }
        ],
        heroStat: displayRpm != null ? `${Math.round(displayRpm)} RPM` : undefined,
        series: [{ label: "转速", points: fan.rpm, valueFormatter: revolutions }],
        valueFormatter: revolutions
      } satisfies DeviceChartTile;
    });
  }
};

/**
 * 渲染一个分区里的全部图表磁贴。
 *
 * 页面只管分区外壳与锚点，磁贴的展开、跨度与空态判定都收在这里，
 * 这样 `DeviceDetailsPage` 不需要知道任何具体指标。
 */
export function DeviceChartCells({ section, context }: { section: DashboardSectionSpec; context: DeviceChartContext }) {
  // 图表点数上限由运行时画像决定（远程会话与内存吃紧时会下调），
  // 这里统一裁剪，避免每张图各自实现一遍。
  const { chartPointLimit } = useWorkspaceUi();

  const cells = section.charts.flatMap((chart) => {
    if (!isChartAvailable(chart, context.unavailable)) {
      return [{
        node: (
          <DashboardCell key={chart.id} span={chart.span}>
            <ChartTile title={chart.title} emptyMessage={UNAVAILABLE_METRIC_LABEL} />
          </DashboardCell>
        )
      }];
    }
    const renderer: ChartRenderer | undefined = DEVICE_CHART_RENDERERS[chart.id as DeviceChartId];
    if (!renderer) {
      // 类型上不可能走到这里（渲染表被 Record<DeviceChartId, …> 约束），
      // 但 `as` 断言会绕过检查，所以留一个显式可见的兜底而不是静默丢图。
      return [{
        node: (
          <DashboardCell key={chart.id} span={chart.span}>
            <ChartTile title={chart.title} emptyMessage={`图表 ${chart.id} 还没有渲染器`} />
          </DashboardCell>
        )
      }];
    }
    // A renderer that throws on an unexpected payload costs its own card, not
    // the section: the remaining charts keep drawing.
    let tiles: DeviceChartTile[];
    try {
      tiles = renderer(chart, context);
    } catch (error) {
      console.error(`[guanlan] chart ${chart.id} failed to build`, error);
      return [{
        node: (
          <DashboardCell key={chart.id} span={chart.span}>
            <ChartTile title={chart.title} emptyMessage="这张图暂时无法显示" />
          </DashboardCell>
        )
      }];
    }
    return tiles.map((tile) => ({
      node: (
        <DashboardCell key={tile.key} span={tile.span ?? chart.span}>
          <RenderBoundary scope="tile" title={tile.title ?? chart.title} resetKey={context.device.deviceId}>
            {/* 换设备时重新挂载，展开中的详情与查点不会带到另一台设备上。 */}
            <SingleDeviceChartCell key={context.device.deviceId} chart={chart} tile={limitTileSeries(tile, chartPointLimit)} />
          </RenderBoundary>
        </DashboardCell>
      )
    }));
  });

  return <>{cells.map((cell) => cell.node)}</>;
}

function limitTileSeries(tile: DeviceChartTile, chartPointLimit: number): DeviceChartTile {
  if (!tile.series?.length) return tile;
  // `series` is rebuilt on every render, but the point arrays it references come
  // from the snapshot. When every array is already within the limit — the common
  // case — the tile needs no clipped copy, so its point arrays keep their
  // identity and the chart's content-keyed memo survives the poll.
  if (tile.series.every((item) => item.points.length <= chartPointLimit)) return tile;
  return {
    ...tile,
    series: tile.series.map((item) => ({ ...item, points: limitSamplePoints(item.points, chartPointLimit) }))
  };
}

/** 分区级筛选控件的键集合；用 `DeviceSectionId` 而不是 `string`，写错锚点会编译报错。 */
export type DeviceSectionControls = Partial<Record<DeviceSectionId, React.ReactNode>>;
