import type { LiveContainer, LiveDocker, LiveProcess, LiveSnapshot, LiveTopic } from "@dsc/shared";

/**
 * Every failure has a short title for the status pill and banner heading, and
 * the sentence that says what it does and does not mean. The title alone must
 * never read as "empty": a denied Docker socket is not a host without containers.
 */
const messages: Record<string, { title: string; detail: string }> = {
  device_not_connected: { title: "设备未连接", detail: "设备没有可用的实时连接；历史在线状态不会用于下发请求。" },
  device_disconnected: { title: "连接已断开", detail: "设备连接已断开，本次查询未完成。" },
  device_ack_timeout: { title: "设备没有响应", detail: "设备未确认收到请求，不能确认目标可达。" },
  device_response_timeout: { title: "设备响应超时", detail: "设备已接收请求，但未在时限内返回采集结果。" },
  device_capability_unavailable: { title: "设备端不支持", detail: "当前 Agent 不支持这项能力，请升级设备端。" },
  docker_unavailable: { title: "无法访问 Docker", detail: "当前 Agent 无法访问 Docker；请检查是否安装、启动，以及服务账户的 Docker 环境。" },
  docker_permission_denied: { title: "没有 Docker 读取权限", detail: "Agent 没有读取 Docker 的权限，不代表没有容器。" },
  collection_busy: { title: "设备繁忙", detail: "设备正在采集上一批数据，稍后重试。" },
  collection_disabled: { title: "设备已关闭采集", detail: "设备已关闭采集或云同步。" },
  collection_failed: { title: "采集失败", detail: "设备采集失败，不能将失败当作空列表。" },
  query_expired: { title: "本次查询超时", detail: "本次采集已超时；过期结果不会补发。" },
  invalid_result: { title: "结果未通过校验", detail: "设备返回的数据未通过校验（可能是设备端与中枢版本不一致），本次结果已丢弃。" },
  live_query_capacity_exceeded: { title: "中枢繁忙", detail: "中枢实时查询已达到并发上限。" },
  live_agent_upgrade_required: { title: "需要升级客户端", detail: "当前桌面桥接不支持实时查看，请升级客户端。" },
  live_view_hidden: { title: "已暂停", detail: "窗口隐藏时暂停实时查询，回到窗口后自动继续。" },
  live_session_required: { title: "需要登录中枢", detail: "请先连接并登录中枢，离线缓存不能提供实时能力。" },
  hub_login_required: { title: "需要登录中枢", detail: "请先连接并登录中枢，离线缓存不能提供实时能力。" },
  request_timeout: { title: "中枢响应超时", detail: "中枢没有在时限内响应本次查询。" }
};
const unknownFailure = { title: "查询未完成", detail: "实时查询未完成，请检查中枢连接和登录状态；这里不会用历史缓存替代实时结果。" };

/** Failures after which the last result may stay on screen, marked stale, until it expires. */
const transientCodes = new Set(["collection_busy", "query_expired", "device_response_timeout", "invalid_result", "live_query_capacity_exceeded", "request_timeout"]);
/** Failures meaning there is no usable channel: poll the connection, not the device. */
const disconnectedCodes = new Set(["device_not_connected", "device_disconnected", "device_capability_unavailable"]);

export function liveErrorCode(error: unknown): string | null {
  const text = error instanceof Error ? error.message : "";
  return text.match(/[a-z]+(?:_[a-z]+)+/g)?.find((code) => code in messages) ?? null;
}

export function isTransientLiveError(error: unknown): boolean {
  const code = liveErrorCode(error);
  return code !== null && transientCodes.has(code);
}

export function isDisconnectedLiveError(error: unknown): boolean {
  const code = liveErrorCode(error);
  return code !== null && disconnectedCodes.has(code);
}

export interface LiveFailure { title: string; detail: string; transient: boolean }

export function describeLiveError(error: unknown): LiveFailure {
  const code = liveErrorCode(error);
  return { ...(code ? messages[code] : unknownFailure), transient: code !== null && transientCodes.has(code) };
}

export function liveErrorMessage(error: unknown): string {
  return describeLiveError(error).detail;
}

export type LiveStatusTone = "connecting" | "live" | "stale" | "paused" | "unavailable";

/**
 * The one line that says whether what is on screen is current. It is derived
 * here, not in the view, so "live" can only be claimed for a confirmed result
 * that has not expired.
 */
export function liveStatus({ paused, hasResult, expired, failure, ageSeconds }: { paused: boolean; hasResult: boolean; expired: boolean; failure: LiveFailure | null; ageSeconds: number }): { tone: LiveStatusTone; label: string } {
  if (paused) return { tone: "paused", label: "已暂停" };
  const age = ageSeconds <= 1 ? "刚刚" : `${ageSeconds} 秒前`;
  if (hasResult && !expired) return failure ? { tone: "stale", label: `${failure.title} · 显示${ageSeconds <= 1 ? "刚才" : ` ${ageSeconds} 秒前`}的结果` } : { tone: "live", label: `实时 · ${age}` };
  if (failure) return { tone: "unavailable", label: failure.title };
  if (expired) return { tone: "stale", label: "结果已过期，等待设备确认" };
  return { tone: "connecting", label: "正在连接设备" };
}

/** The Hub only answers from a ready session; the view still refuses an answer for another device or topic. */
export function acceptsLiveSnapshot(result: LiveSnapshot, deviceId: string, topic: LiveTopic): boolean {
  return result.deviceId === deviceId && result.topic === topic && typeof result.sessionId === "string" && result.sessionId.length > 0;
}

export interface ContainerRates { networkRx: number | null; networkTx: number | null; blockRead: number | null; blockWrite: number | null }

/**
 * Per-second rates between two Docker snapshots of the same Engine. Counters
 * that are missing or went backwards (container restarted) stay null.
 */
export function containerRates(previous: LiveDocker | null, current: LiveDocker): Map<string, ContainerRates> {
  const result = new Map<string, ContainerRates>();
  const seconds = previous ? (Date.parse(current.observedAt) - Date.parse(previous.observedAt)) / 1000 : 0;
  const before = new Map(previous && previous.engineId === current.engineId && seconds > 0 ? previous.items.map((item) => [item.id, item]) : []);
  const rate = (from: number | null | undefined, to: number | null) => from === null || from === undefined || to === null || to < from ? null : (to - from) / seconds;
  for (const item of current.items) {
    const old = before.get(item.id);
    result.set(item.id, {
      networkRx: rate(old?.networkRxBytes, item.networkRxBytes), networkTx: rate(old?.networkTxBytes, item.networkTxBytes),
      blockRead: rate(old?.blockReadBytes, item.blockReadBytes), blockWrite: rate(old?.blockWriteBytes, item.blockWriteBytes)
    });
  }
  return result;
}

export type ContainerHealth = "running" | "problem" | "stopped";

/**
 * Three answers a reader scans for: fine, needs attention, not running. A
 * container that reports "(unhealthy)" or keeps restarting is running in
 * Docker's terms but is the one the reader came looking for.
 */
export function containerHealth(container: Pick<LiveContainer, "state" | "status">): ContainerHealth {
  const state = container.state.toLowerCase();
  if (state === "restarting" || state === "dead" || state === "removing" || /\(unhealthy\)/i.test(container.status)) return "problem";
  if (state === "running") return "running";
  return "stopped";
}

const containerStateNames: Record<string, string> = { running: "运行中", exited: "已停止", restarting: "重启中", paused: "已暂停", created: "已创建", dead: "已失效", removing: "删除中" };

export function containerStateLabel(container: Pick<LiveContainer, "state" | "status">): string {
  if (/\(unhealthy\)/i.test(container.status)) return "不健康";
  return containerStateNames[container.state.toLowerCase()] ?? container.state;
}

export type ContainerGroupTone = "problem" | "running" | "partial" | "stopped";
export type ContainerSortKey = "smart" | "cpu" | "memory" | "name";
export type ContainerSourceFilter = "all" | "compose" | "standalone";

export interface ContainerGroup {
  key: string;
  project: string | null;
  items: LiveContainer[];
  runningCount: number;
  problemCount: number;
  stoppedCount: number;
  /** Running containers in this group whose stats were sampled on this snapshot. */
  sampledRunningCount: number;
  /** Running containers in this group eligible for Docker stats. */
  expectedStatsCount: number;
  /** True when totals reflect only a subset of running containers (sampling rotation limit). */
  partialStats: boolean;
  tone: ContainerGroupTone;
  cpuPercent: number | null;
  memoryBytes: number | null;
  networkRxRate: number | null;
  networkTxRate: number | null;
  blockReadRate: number | null;
  blockWriteRate: number | null;
}

export interface ContainerDisplayName {
  prefix: string | null;
  primary: string;
}

export interface ImageDisplayParts {
  namespace: string | null;
  name: string;
  tag: string | null;
}

const sumKnown = (values: Array<number | null | undefined>) =>
  values.some((value) => value !== null && value !== undefined)
    ? values.reduce<number>((total, value) => total + (value ?? 0), 0)
    : null;

const healthRank: Record<ContainerHealth, number> = { problem: 0, running: 1, stopped: 2 };

export function containerGroupKey(project: string | null): string {
  return project === null ? "__standalone__" : `project:${project}`;
}

export function isGroupDefaultCollapsed(group: Pick<ContainerGroup, "project" | "runningCount" | "problemCount">): boolean {
  return group.project !== null && group.runningCount === 0 && group.problemCount === 0;
}

export function isContainerGroupOpen(
  group: Pick<ContainerGroup, "key" | "project" | "runningCount" | "problemCount">,
  manualToggles: ReadonlyMap<string, boolean>,
  searching: boolean
): boolean {
  if (searching) return true;
  const manual = manualToggles.get(group.key);
  if (manual !== undefined) return manual;
  return !isGroupDefaultCollapsed(group);
}

/**
 * Visually dim the repeated `<project>-` or `<project>_` prefix inside a Compose
 * group while preserving every character of the exact container name.
 */
export function splitContainerDisplayName(name: string, project: string | null): ContainerDisplayName {
  if (!project) return { prefix: null, primary: name };
  const lowerName = name.toLowerCase();
  const lowerProject = project.toLowerCase();
  if (
    lowerName.length > lowerProject.length + 1 &&
    lowerName.startsWith(lowerProject) &&
    (name[project.length] === "-" || name[project.length] === "_")
  ) {
    const primary = name.slice(project.length + 1);
    if (primary.length > 0) {
      return { prefix: name.slice(0, project.length + 1), primary };
    }
  }
  return { prefix: null, primary: name };
}

/** Split registry/org prefix and tag so the image repository name stays readable on narrow screens. */
export function splitImageDisplay(image: string): ImageDisplayParts {
  const trimmed = image.trim();
  if (!trimmed) return { namespace: null, name: "", tag: null };
  const slash = trimmed.lastIndexOf("/");
  const namespace = slash >= 0 ? trimmed.slice(0, slash + 1) : null;
  const tail = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  if (!namespace && /^sha256:[a-f0-9]+$/i.test(tail)) {
    return { namespace: null, name: tail, tag: null };
  }
  const digestAt = tail.indexOf("@");
  if (digestAt > 0) {
    return { namespace, name: tail.slice(0, digestAt), tag: tail.slice(digestAt) };
  }
  const colon = tail.lastIndexOf(":");
  if (colon > 0 && colon < tail.length - 1) {
    return { namespace, name: tail.slice(0, colon), tag: tail.slice(colon + 1) };
  }
  return { namespace, name: tail, tag: null };
}

/** Matches container name, Compose project, image, or ID prefix. */
export function matchesContainer(item: LiveContainer, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return `${item.name} ${item.project ?? ""} ${item.image} ${item.id}`.toLowerCase().includes(needle);
}

/** Sort containers inside a group or standalone section; unknown metrics sort last. */
export function sortContainers(items: LiveContainer[], key: ContainerSortKey): LiveContainer[] {
  const byName = (left: LiveContainer, right: LiveContainer) =>
    left.name.toLowerCase().localeCompare(right.name.toLowerCase()) || left.id.localeCompare(right.id);
  const bySmart = (left: LiveContainer, right: LiveContainer) =>
    healthRank[containerHealth(left)] - healthRank[containerHealth(right)] || byName(left, right);
  if (key === "name") return [...items].sort(byName);
  if (key === "smart") return [...items].sort(bySmart);
  const pick = (item: LiveContainer) => key === "cpu" ? item.cpuPercent : item.memoryBytes;
  return [...items].sort((left, right) => {
    const a = pick(left), b = pick(right);
    if (a == null || b == null) return a == null && b == null ? bySmart(left, right) : a == null ? 1 : -1;
    return (b - a) || bySmart(left, right);
  });
}

function summarizeGroup(project: string | null, members: LiveContainer[], rates?: ReadonlyMap<string, ContainerRates>): ContainerGroup {
  let runningCount = 0;
  let problemCount = 0;
  let stoppedCount = 0;
  let expectedStatsCount = 0;
  let sampledRunningCount = 0;
  for (const item of members) {
    const health = containerHealth(item);
    if (health === "running") runningCount++;
    else if (health === "problem") problemCount++;
    else stoppedCount++;
    if (item.state.toLowerCase() === "running") {
      expectedStatsCount++;
      if (item.cpuPercent !== null || item.memoryBytes !== null) sampledRunningCount++;
    }
  }
  const tone: ContainerGroupTone =
    problemCount > 0 ? "problem"
      : runningCount === members.length && members.length > 0 ? "running"
        : runningCount > 0 ? "partial"
          : "stopped";
  return {
    key: containerGroupKey(project),
    project,
    items: members,
    runningCount,
    problemCount,
    stoppedCount,
    sampledRunningCount,
    expectedStatsCount,
    partialStats: expectedStatsCount > 0 && sampledRunningCount > 0 && sampledRunningCount < expectedStatsCount,
    tone,
    cpuPercent: sumKnown(members.map((item) => item.cpuPercent)),
    memoryBytes: sumKnown(members.map((item) => item.memoryBytes)),
    networkRxRate: rates ? sumKnown(members.map((item) => rates.get(item.id)?.networkRx)) : null,
    networkTxRate: rates ? sumKnown(members.map((item) => rates.get(item.id)?.networkTx)) : null,
    blockReadRate: rates ? sumKnown(members.map((item) => rates.get(item.id)?.blockRead)) : null,
    blockWriteRate: rates ? sumKnown(members.map((item) => rates.get(item.id)?.blockWrite)) : null
  };
}

/** Compose projects in name order, containers without one last; totals only count what was read. */
export function groupContainers(items: LiveContainer[], rates?: ReadonlyMap<string, ContainerRates>): ContainerGroup[] {
  const groups = new Map<string | null, LiveContainer[]>();
  for (const item of items) {
    const bucket = groups.get(item.project);
    if (bucket) bucket.push(item);
    else groups.set(item.project, [item]);
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left === null ? 1 : right === null ? -1 : left.localeCompare(right))
    .map(([project, members]) => summarizeGroup(project, members, rates));
}

/** Sort Compose groups (keeping standalone group last if present); unknown metrics sort last. */
export function sortContainerGroups(groups: ContainerGroup[], key: ContainerSortKey): ContainerGroup[] {
  const byName = (left: ContainerGroup, right: ContainerGroup) =>
    (left.project ?? "").toLowerCase().localeCompare((right.project ?? "").toLowerCase());
  const bySmart = (left: ContainerGroup, right: ContainerGroup) => {
    const leftProblem = left.problemCount > 0 ? 0 : 1;
    const rightProblem = right.problemCount > 0 ? 0 : 1;
    if (leftProblem !== rightProblem) return leftProblem - rightProblem;
    if (left.problemCount !== right.problemCount) return right.problemCount - left.problemCount;
    const leftActive = left.runningCount > 0 ? 0 : 1;
    const rightActive = right.runningCount > 0 ? 0 : 1;
    if (leftActive !== rightActive) return leftActive - rightActive;
    return byName(left, right);
  };
  return [...groups].sort((left, right) => {
    if (left.project === null && right.project === null) return 0;
    if (left.project === null) return 1;
    if (right.project === null) return -1;
    if (key === "name") return byName(left, right);
    if (key === "smart") return bySmart(left, right);
    const pick = (group: ContainerGroup) => key === "cpu" ? group.cpuPercent : group.memoryBytes;
    const a = pick(left), b = pick(right);
    if (a == null || b == null) return a == null && b == null ? bySmart(left, right) : a == null ? 1 : -1;
    return (b - a) || bySmart(left, right);
  });
}

export type ProcessSortKey = "name" | "pid" | "cpu" | "gpu" | "disk" | "memory" | "threads";

/** Combined storage throughput; null only when neither direction was read. */
export function processDiskRate(item: LiveProcess): number | null {
  const read = item.diskReadBytesPerSec ?? null, write = item.diskWriteBytesPerSec ?? null;
  return read == null && write == null ? null : (read ?? 0) + (write ?? 0);
}

/** Unknown values ("—") sort after every known one in either direction: missing is not small. */
export function sortProcesses(items: LiveProcess[], key: ProcessSortKey, descending: boolean): LiveProcess[] {
  const value = (item: LiveProcess): number | string | null | undefined => key === "name" ? item.name.toLowerCase() : key === "pid" ? item.pid : key === "cpu" ? item.cpuPercent : key === "gpu" ? item.gpuPercent : key === "disk" ? processDiskRate(item) : key === "memory" ? item.memoryBytes : item.threads;
  return [...items].sort((left, right) => {
    const a = value(left), b = value(right);
    if (a == null || b == null) return a == null && b == null ? left.pid - right.pid : a == null ? 1 : -1;
    const order = typeof a === "string" ? a.localeCompare(b as string) : a - (b as number);
    return (descending ? -order : order) || left.pid - right.pid;
  });
}

/**
 * Rows that jump while someone is reading them cannot be read. While the order
 * is held, rows keep their previous positions and new ones join at the end;
 * rows that went away drop out.
 */
export function holdOrder(previous: readonly string[], next: readonly string[]): string[] {
  const present = new Set(next);
  const kept = previous.filter((id) => present.has(id));
  const known = new Set(kept);
  return [...kept, ...next.filter((id) => !known.has(id))];
}
