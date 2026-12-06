import React, { useEffect, useMemo, useRef, useState } from "react";
import type { LiveContainer, LiveDocker } from "@dsc/shared";
import { formatBytes } from "../formatters";
import { M3Badge, M3Chip, M3SearchBar, M3SegmentedControl, M3Select } from "../m3";
import { Button, Icon } from "../ui";
import {
  containerHealth,
  containerStateLabel,
  groupContainers,
  holdOrder,
  isContainerGroupOpen,
  matchesContainer,
  sortContainerGroups,
  sortContainers,
  splitContainerDisplayName,
  splitImageDisplay,
  type ContainerGroup,
  type ContainerHealth,
  type ContainerRates,
  type ContainerSortKey,
  type ContainerSourceFilter
} from "../livePresentation";
import { BarValue, LiveNote } from "./LiveTables";

const REORDER_MS = 5_000;
const STANDALONE_LAYOUT_STORAGE_KEY = "dsc-docker-standalone-layout";

type StandaloneLayout = "grid" | "list";

const healthFilters: Array<{ id: ContainerHealth; label: string }> = [
  { id: "problem", label: "需要关注" },
  { id: "running", label: "运行中" },
  { id: "stopped", label: "未运行" }
];

const sortOptions: Array<{ value: ContainerSortKey; label: string }> = [
  { value: "smart", label: "智能优先" },
  { value: "cpu", label: "按 CPU 占用" },
  { value: "memory", label: "按内存占用" },
  { value: "name", label: "按名称" }
];

const rateText = (value: number | null | undefined) =>
  value === null || value === undefined ? "—" : `${formatBytes(value)}/s`;

function readStandaloneLayout(): StandaloneLayout {
  if (typeof window === "undefined") return "grid";
  try {
    return window.localStorage.getItem(STANDALONE_LAYOUT_STORAGE_KEY) === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

function saveStandaloneLayout(layout: StandaloneLayout) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STANDALONE_LAYOUT_STORAGE_KEY, layout);
  } catch {
    /* Restricted storage environments keep in-memory state. */
  }
}

function useCompactLayout(forcedCompact: boolean): boolean {
  const [narrow, setNarrow] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 839px)").matches
      : false
  );
  useEffect(() => {
    if (forcedCompact || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(max-width: 839px)");
    setNarrow(media.matches);
    const onChange = (event: MediaQueryListEvent) => setNarrow(event.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [forcedCompact]);
  return forcedCompact || narrow;
}

function ContainerNameText({ name, project }: { name: string; project: string | null }) {
  const parts = splitContainerDisplayName(name, project);
  return (
    <span className="live-docker__name" title={name}>
      {parts.prefix ? <span className="live-docker__name-prefix">{parts.prefix}</span> : null}
      <span className="live-docker__name-primary">{parts.primary}</span>
    </span>
  );
}

function ImageText({ image }: { image: string }) {
  const parts = splitImageDisplay(image);
  if (!parts.name) return <span className="live-docker__image live-table__mono">—</span>;
  return (
    <span className="live-docker__image live-table__mono" title={image}>
      {parts.namespace ? <span className="live-docker__image-ns">{parts.namespace}</span> : null}
      <span className="live-docker__image-repo">{parts.name}</span>
      {parts.tag ? <span className="live-docker__image-tag">{parts.tag.startsWith("@") ? parts.tag : `:${parts.tag}`}</span> : null}
    </span>
  );
}

function groupBadgeSpec(group: ContainerGroup): {
  label: string;
  tone: "success" | "warning" | "error" | "info" | "neutral";
} {
  const total = group.items.length;
  if (group.problemCount > 0) {
    return {
      label: `${group.runningCount}/${total} 运行 · ${group.problemCount} 异常`,
      tone: "warning"
    };
  }
  if (group.runningCount === total && total > 0) {
    return { label: `${group.runningCount}/${total} 运行`, tone: "success" };
  }
  if (group.runningCount > 0) {
    return { label: `${group.runningCount}/${total} 运行`, tone: "info" };
  }
  return { label: `0/${total} 运行 · 已停止`, tone: "neutral" };
}

function StackHealthBar({ group }: { group: ContainerGroup }) {
  const total = group.items.length;
  if (total <= 0) return null;
  const runningPct = (group.runningCount / total) * 100;
  const problemPct = (group.problemCount / total) * 100;
  const stoppedPct = (group.stoppedCount / total) * 100;
  const summary = [
    group.runningCount > 0 ? `${group.runningCount} 运行中` : "",
    group.problemCount > 0 ? `${group.problemCount} 需要关注` : "",
    group.stoppedCount > 0 ? `${group.stoppedCount} 未运行` : ""
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <span className="live-stack__health-bar" role="img" aria-label={`容器状态分布：${summary}`} title={summary}>
      {runningPct > 0 && <span className="live-stack__health-seg is-running" style={{ width: `${runningPct}%` }} />}
      {problemPct > 0 && <span className="live-stack__health-seg is-problem" style={{ width: `${problemPct}%` }} />}
      {stoppedPct > 0 && <span className="live-stack__health-seg is-stopped" style={{ width: `${stoppedPct}%` }} />}
    </span>
  );
}

function ContainerDetailBlock({
  item,
  rate,
  copied,
  onCopyId
}: {
  item: LiveContainer;
  rate: ContainerRates | undefined;
  copied: boolean;
  onCopyId: (id: string) => void;
}) {
  const shortId = item.id.slice(0, 12);
  return (
    <dl className="live-docker__detail-grid">
      <div>
        <dt>容器 ID</dt>
        <dd className="live-docker__id-cell">
          <span className="live-table__mono" title={item.id}>{shortId}</span>
          <button
            type="button"
            className="live-docker__copy-btn"
            onClick={() => onCopyId(item.id)}
            aria-label={`复制容器 ${item.name} 的完整 ID`}
          >
            <Icon name={copied ? "check" : "copy"} size={13} />
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        </dd>
      </div>
      <div>
        <dt>归属</dt>
        <dd>{item.project ? `Compose · ${item.project}` : "独立容器"}</dd>
      </div>
      <div className="live-docker__detail-wide">
        <dt>完整镜像</dt>
        <dd className="live-table__mono live-docker__wrap">{item.image || "—"}</dd>
      </div>
      <div>
        <dt>状态详情</dt>
        <dd className="live-docker__wrap">{item.status || containerStateLabel(item)}</dd>
      </div>
      <div>
        <dt>内存 / 限额</dt>
        <dd>
          {item.memoryBytes === null ? "—" : formatBytes(item.memoryBytes)}
          {" / "}
          {item.memoryLimitBytes === null ? "无限额" : formatBytes(item.memoryLimitBytes)}
        </dd>
      </div>
      <div>
        <dt>网络实时 / 累计</dt>
        <dd>
          ↓ {rateText(rate?.networkRx)} ↑ {rateText(rate?.networkTx)}
          {item.networkRxBytes !== null || item.networkTxBytes !== null
            ? `（累计 ↓ ${item.networkRxBytes === null ? "—" : formatBytes(item.networkRxBytes)} / ↑ ${item.networkTxBytes === null ? "—" : formatBytes(item.networkTxBytes)}）`
            : ""}
        </dd>
      </div>
      <div>
        <dt>磁盘实时 / 累计</dt>
        <dd>
          读 {rateText(rate?.blockRead)} 写 {rateText(rate?.blockWrite)}
          {item.blockReadBytes !== null || item.blockWriteBytes !== null
            ? `（累计 读 ${item.blockReadBytes === null ? "—" : formatBytes(item.blockReadBytes)} / 写 ${item.blockWriteBytes === null ? "—" : formatBytes(item.blockWriteBytes)}）`
            : ""}
        </dd>
      </div>
    </dl>
  );
}

function AlignedContainerTable({
  items,
  project,
  rates,
  expandedId,
  copiedId,
  onToggleExpand,
  onCopyId,
  ariaLabel
}: {
  items: LiveContainer[];
  project: string | null;
  rates: Map<string, ContainerRates>;
  expandedId: string | null;
  copiedId: string | null;
  onToggleExpand: (id: string) => void;
  onCopyId: (id: string) => void;
  ariaLabel: string;
}) {
  return (
    <div className="live-docker__table-wrap">
      <table className="live-table live-docker-table" aria-label={ariaLabel}>
        <colgroup>
          <col className="live-docker-table__col-name" />
          <col className="live-docker-table__col-state" />
          <col className="live-docker-table__col-cpu" />
          <col className="live-docker-table__col-mem" />
          <col className="live-docker-table__col-io" />
        </colgroup>
        <thead>
          <tr>
            <th scope="col">容器 / 镜像</th>
            <th scope="col">状态</th>
            <th scope="col" data-align="end">
              CPU{" "}
              <span className="live-table__info" title="按单核计数，多核满载可超过 100%">
                <Icon name="info" size={13} />
                <span className="workspace-visually-hidden">按单核计数，多核满载可超过 100%</span>
              </span>
            </th>
            <th scope="col" data-align="end">内存</th>
            <th scope="col" data-align="end">
              I/O{" "}
              <span className="live-table__info" title="相邻两次查询之间的速率，第一次查询为“—”；展开行可看累计值">
                <Icon name="info" size={13} />
                <span className="workspace-visually-hidden">相邻两次查询之间的速率，第一次查询为“—”</span>
              </span>
            </th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => {
            const health = containerHealth(item);
            const rate = rates.get(item.id);
            const open = expandedId === item.id;
            return (
              <React.Fragment key={item.id}>
                <tr className={`live-docker-table__row live-docker-table__row--${health}${open ? " is-expanded" : ""}`}>
                  <td>
                    <button
                      type="button"
                      className="live-docker__row-trigger"
                      aria-expanded={open}
                      onClick={() => onToggleExpand(item.id)}
                    >
                      <Icon name={open ? "chevron" : "chevronRight"} size={14} />
                      <span className="live-docker__row-identity">
                        <ContainerNameText name={item.name} project={project} />
                        <ImageText image={item.image} />
                      </span>
                    </button>
                  </td>
                  <td>
                    <span className={`live-chip live-chip--${health}`}>{containerStateLabel(item)}</span>
                    <small title={item.status}>{item.status}</small>
                  </td>
                  <td data-align="end">
                    {item.cpuPercent === null ? "—" : <BarValue text={`${item.cpuPercent.toFixed(1)}%`} ratio={item.cpuPercent / 100} />}
                  </td>
                  <td data-align="end">
                    {item.memoryBytes === null ? (
                      "—"
                    ) : (
                      <BarValue
                        text={formatBytes(item.memoryBytes)}
                        ratio={item.memoryLimitBytes ? item.memoryBytes / item.memoryLimitBytes : null}
                      />
                    )}
                    <small>{item.memoryLimitBytes === null ? "无限额" : `限额 ${formatBytes(item.memoryLimitBytes)}`}</small>
                  </td>
                  <td data-align="end" className="live-table__io">
                    <span>网络 ↓ {rateText(rate?.networkRx)} ↑ {rateText(rate?.networkTx)}</span>
                    <small>磁盘 读 {rateText(rate?.blockRead)} 写 {rateText(rate?.blockWrite)}</small>
                  </td>
                </tr>
                {open && (
                  <tr className="live-table__detail">
                    <td colSpan={5}>
                      <ContainerDetailBlock
                        item={item}
                        rate={rate}
                        copied={copiedId === item.id}
                        onCopyId={onCopyId}
                      />
                    </td>
                  </tr>
                )}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function CompactContainerList({
  items,
  project,
  rates,
  expandedId,
  copiedId,
  onToggleExpand,
  onCopyId
}: {
  items: LiveContainer[];
  project: string | null;
  rates: Map<string, ContainerRates>;
  expandedId: string | null;
  copiedId: string | null;
  onToggleExpand: (id: string) => void;
  onCopyId: (id: string) => void;
}) {
  return (
    <ul className="live-docker-compact-list">
      {items.map((item) => {
        const health = containerHealth(item);
        const rate = rates.get(item.id);
        const open = expandedId === item.id;
        const memRatio = item.memoryBytes !== null && item.memoryLimitBytes ? item.memoryBytes / item.memoryLimitBytes : null;
        return (
          <li key={item.id} className={`live-docker-compact-item live-docker-compact-item--${health}${open ? " is-expanded" : ""}`}>
            <button
              type="button"
              className="live-docker-compact-item__trigger"
              aria-expanded={open}
              onClick={() => onToggleExpand(item.id)}
            >
              <div className="live-docker-compact-item__top">
                <Icon name={open ? "chevron" : "chevronRight"} size={14} />
                <ContainerNameText name={item.name} project={project} />
                <span className={`live-chip live-chip--${health}`}>{containerStateLabel(item)}</span>
              </div>
              <div className="live-docker-compact-item__sub">
                <ImageText image={item.image} />
                {item.status ? <span className="live-docker-compact-item__status">{item.status}</span> : null}
              </div>
              {health !== "stopped" && (
                <div className="live-docker-compact-item__metrics">
                  <span>CPU <strong>{item.cpuPercent === null ? "—" : `${item.cpuPercent.toFixed(1)}%`}</strong></span>
                  <span>
                    内存{" "}
                    <strong>
                      {item.memoryBytes === null ? "—" : formatBytes(item.memoryBytes)}
                      {item.memoryLimitBytes ? ` / ${formatBytes(item.memoryLimitBytes)}` : ""}
                    </strong>
                  </span>
                  {(rate?.networkRx != null || rate?.networkTx != null) && (
                    <span>网络 <strong>↓ {rateText(rate?.networkRx)} ↑ {rateText(rate?.networkTx)}</strong></span>
                  )}
                </div>
              )}
              {health !== "stopped" && memRatio !== null && (
                <span className="live-docker-compact-item__bar" aria-hidden="true">
                  <span style={{ width: `${Math.max(0, Math.min(1, memRatio)) * 100}%` }} />
                </span>
              )}
            </button>
            {open && (
              <div className="live-docker-compact-item__detail">
                <ContainerDetailBlock
                  item={item}
                  rate={rate}
                  copied={copiedId === item.id}
                  onCopyId={onCopyId}
                />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function ComposeStackCard({
  group,
  open,
  compact,
  rates,
  expandedId,
  copiedId,
  onToggleGroup,
  onToggleExpand,
  onCopyId
}: {
  group: ContainerGroup;
  open: boolean;
  compact: boolean;
  rates: Map<string, ContainerRates>;
  expandedId: string | null;
  copiedId: string | null;
  onToggleGroup: () => void;
  onToggleExpand: (id: string) => void;
  onCopyId: (id: string) => void;
}) {
  const badge = groupBadgeSpec(group);
  const hasNetwork = group.networkRxRate !== null || group.networkTxRate !== null;
  return (
    <article className={`live-stack live-stack--${group.tone}${open ? " is-open" : ""}`}>
      <button type="button" className="live-stack__header" aria-expanded={open} onClick={onToggleGroup}>
        <span className="live-stack__identity">
          <span className="live-stack__chevron" aria-hidden="true">
            <Icon name={open ? "chevron" : "chevronRight"} size={16} />
          </span>
          <span className={`live-stack__dot live-stack__dot--${group.tone}`} aria-hidden="true" />
          <Icon name="layers" size={16} />
          <strong className="live-stack__title">{group.project}</strong>
          <M3Badge tone={badge.tone}>{badge.label}</M3Badge>
          {group.partialStats && (
            <span
              className="live-stack__partial"
              title={`受单次采样上限轮换影响，组内 ${group.sampledRunningCount}/${group.expectedStatsCount} 个运行中容器有资源读数，合计仅统计已采样成员`}
            >
              部分采样 {group.sampledRunningCount}/{group.expectedStatsCount}
            </span>
          )}
        </span>
        <span className="live-stack__metrics">
          <span className="live-stack__metric">
            <small>CPU</small>
            <strong>{group.cpuPercent === null ? "—" : `${group.cpuPercent.toFixed(1)}%`}</strong>
          </span>
          <span className="live-stack__metric">
            <small>内存</small>
            <strong>{group.memoryBytes === null ? "—" : formatBytes(group.memoryBytes)}</strong>
          </span>
          {!compact && hasNetwork && (
            <span className="live-stack__metric live-stack__metric--net">
              <small>网络</small>
              <strong>↓ {rateText(group.networkRxRate)} ↑ {rateText(group.networkTxRate)}</strong>
            </span>
          )}
        </span>
      </button>
      <StackHealthBar group={group} />
      {open && (
        <div className="live-stack__body">
          {compact ? (
            <CompactContainerList
              items={group.items}
              project={group.project}
              rates={rates}
              expandedId={expandedId}
              copiedId={copiedId}
              onToggleExpand={onToggleExpand}
              onCopyId={onCopyId}
            />
          ) : (
            <AlignedContainerTable
              items={group.items}
              project={group.project}
              rates={rates}
              expandedId={expandedId}
              copiedId={copiedId}
              onToggleExpand={onToggleExpand}
              onCopyId={onCopyId}
              ariaLabel={`${group.project} 容器列表`}
            />
          )}
        </div>
      )}
    </article>
  );
}

function StandaloneCardGrid({
  items,
  rates,
  expandedId,
  copiedId,
  onToggleExpand,
  onCopyId
}: {
  items: LiveContainer[];
  rates: Map<string, ContainerRates>;
  expandedId: string | null;
  copiedId: string | null;
  onToggleExpand: (id: string) => void;
  onCopyId: (id: string) => void;
}) {
  return (
    <ul className="live-solo-grid" aria-label="独立容器卡片">
      {items.map((item) => {
        const health = containerHealth(item);
        const rate = rates.get(item.id);
        const open = expandedId === item.id;
        const cpuRatio = item.cpuPercent === null ? null : Math.max(0, Math.min(1, item.cpuPercent / 100));
        const memRatio =
          item.memoryBytes !== null && item.memoryLimitBytes
            ? Math.max(0, Math.min(1, item.memoryBytes / item.memoryLimitBytes))
            : null;
        return (
          <li key={item.id} className={`live-solo-card live-solo-card--${health}${open ? " is-expanded" : ""}`}>
            <button
              type="button"
              className="live-solo-card__trigger"
              aria-expanded={open}
              onClick={() => onToggleExpand(item.id)}
            >
              <div className="live-solo-card__head">
                <span className={`live-stack__dot live-stack__dot--${health}`} aria-hidden="true" />
                <ContainerNameText name={item.name} project={null} />
                <span className={`live-chip live-chip--${health}`}>{containerStateLabel(item)}</span>
              </div>
              <div className="live-solo-card__image">
                <ImageText image={item.image} />
              </div>
              {health !== "stopped" ? (
                <div className="live-solo-card__metrics">
                  <div className="live-solo-card__metric">
                    <div className="live-solo-card__metric-row">
                      <span>CPU</span>
                      <strong>{item.cpuPercent === null ? "—" : `${item.cpuPercent.toFixed(1)}%`}</strong>
                    </div>
                    <span className="live-solo-card__bar" aria-hidden="true">
                      {cpuRatio !== null ? <span style={{ width: `${cpuRatio * 100}%` }} /> : null}
                    </span>
                  </div>
                  <div className="live-solo-card__metric">
                    <div className="live-solo-card__metric-row">
                      <span>内存</span>
                      <strong>{item.memoryBytes === null ? "—" : formatBytes(item.memoryBytes)}</strong>
                    </div>
                    <span className="live-solo-card__bar" aria-hidden="true">
                      {memRatio !== null ? <span style={{ width: `${memRatio * 100}%` }} /> : null}
                    </span>
                    <small>{item.memoryLimitBytes === null ? "无限额" : `限额 ${formatBytes(item.memoryLimitBytes)}`}</small>
                  </div>
                </div>
              ) : null}
              <div className="live-solo-card__foot">
                <span className="live-solo-card__status" title={item.status}>
                  {health !== "stopped" && (rate?.networkRx != null || rate?.networkTx != null)
                    ? `↓ ${rateText(rate?.networkRx)} ↑ ${rateText(rate?.networkTx)} · ${item.status}`
                    : item.status || containerStateLabel(item)}
                </span>
                <span className="live-solo-card__more" aria-hidden="true">
                  <Icon name={open ? "chevron" : "chevronRight"} size={14} />
                </span>
              </div>
            </button>
            {open && (
              <div className="live-solo-card__detail">
                <ContainerDetailBlock
                  item={item}
                  rate={rate}
                  copied={copiedId === item.id}
                  onCopyId={onCopyId}
                />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

interface DockerOrderState {
  groupKeys: string[];
  itemIdsByGroup: Map<string, string[]>;
  at: number;
  signature: string;
}

export function DockerTable({
  data,
  rates,
  compact = false
}: {
  data: LiveDocker;
  rates: Map<string, ContainerRates>;
  compact?: boolean;
}) {
  const isCompact = useCompactLayout(compact);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ContainerHealth | null>(null);
  const [sourceFilter, setSourceFilter] = useState<ContainerSourceFilter>("all");
  const [sortKey, setSortKey] = useState<ContainerSortKey>("smart");
  const [manualToggles, setManualToggles] = useState<Map<string, boolean>>(() => new Map());
  const [searchToggles, setSearchToggles] = useState<{ needle: string; map: Map<string, boolean> }>(() => ({
    needle: "",
    map: new Map()
  }));
  const [standaloneLayout, setStandaloneLayout] = useState<StandaloneLayout>(readStandaloneLayout);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [pointerInside, setPointerInside] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const orderRef = useRef<DockerOrderState>({
    groupKeys: [],
    itemIdsByGroup: new Map(),
    at: 0,
    signature: ""
  });

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const copyId = (id: string) => {
    void navigator.clipboard?.writeText(id).catch(() => undefined);
    setCopiedId(id);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedId(null);
      copyTimerRef.current = null;
    }, 1500);
  };

  const changeStandaloneLayout = (next: string) => {
    const layout: StandaloneLayout = next === "list" ? "list" : "grid";
    setStandaloneLayout(layout);
    saveStandaloneLayout(layout);
  };

  const needle = query.trim().toLowerCase();
  const searching = needle.length > 0;

  const { counts, composeProjectCount, standaloneTotalCount } = useMemo(() => {
    const healthCounts: Record<ContainerHealth, number> = { running: 0, problem: 0, stopped: 0 };
    const projects = new Set<string>();
    let solo = 0;
    for (const item of data.items) {
      healthCounts[containerHealth(item)]++;
      if (item.project) projects.add(item.project);
      else solo++;
    }
    return {
      counts: healthCounts,
      composeProjectCount: projects.size,
      standaloneTotalCount: solo
    };
  }, [data]);

  const hasBothSources = composeProjectCount > 0 && standaloneTotalCount > 0;
  const effectiveSource: ContainerSourceFilter = hasBothSources ? sourceFilter : "all";

  const visibleItems = useMemo(() => {
    return data.items.filter((item) => {
      if (filter && containerHealth(item) !== filter) return false;
      if (effectiveSource === "compose" && item.project === null) return false;
      if (effectiveSource === "standalone" && item.project !== null) return false;
      return matchesContainer(item, needle);
    });
  }, [data, filter, effectiveSource, needle]);

  const rawGroups = useMemo(() => {
    const grouped = groupContainers(visibleItems, rates).map((group) => ({
      ...group,
      items: sortContainers(group.items, sortKey)
    }));
    return sortContainerGroups(grouped, sortKey);
  }, [visibleItems, rates, sortKey]);

  const dynamicSort = sortKey === "cpu" || sortKey === "memory";
  const signature = `${sortKey}:${filter ?? "all"}:${effectiveSource}:${needle}`;
  const holding = dynamicSort && (pointerInside || expandedId !== null) && orderRef.current.signature === signature;
  const now = Date.now();

  let orderedGroups: ContainerGroup[];
  if (!dynamicSort) {
    orderedGroups = rawGroups;
  } else {
    const fresh = !holding && (orderRef.current.signature !== signature || now - orderRef.current.at >= REORDER_MS);
    if (fresh) {
      orderRef.current = {
        groupKeys: rawGroups.map((group) => group.key),
        itemIdsByGroup: new Map(rawGroups.map((group) => [group.key, group.items.map((item) => item.id)])),
        at: now,
        signature
      };
    } else {
      const nextGroupKeys = holdOrder(orderRef.current.groupKeys, rawGroups.map((group) => group.key));
      const nextItemIds = new Map<string, string[]>();
      for (const group of rawGroups) {
        nextItemIds.set(
          group.key,
          holdOrder(orderRef.current.itemIdsByGroup.get(group.key) ?? [], group.items.map((item) => item.id))
        );
      }
      orderRef.current = { ...orderRef.current, groupKeys: nextGroupKeys, itemIdsByGroup: nextItemIds };
    }
    const byGroupKey = new Map(rawGroups.map((group) => [group.key, group]));
    orderedGroups = orderRef.current.groupKeys
      .map((key) => byGroupKey.get(key))
      .filter((group): group is ContainerGroup => group !== undefined)
      .map((group) => {
        const ids = orderRef.current.itemIdsByGroup.get(group.key) ?? [];
        const byId = new Map(group.items.map((item) => [item.id, item]));
        return {
          ...group,
          items: ids.map((id) => byId.get(id)).filter((item): item is LiveContainer => item !== undefined)
        };
      });
  }

  const composeGroups = orderedGroups.filter((group) => group.project !== null);
  const standaloneGroup = orderedGroups.find((group) => group.project === null) ?? null;

  const composeContainerTotal = composeGroups.reduce((total, group) => total + group.items.length, 0);
  const activeSearchToggles = searchToggles.needle === needle ? searchToggles.map : null;
  const isGroupOpen = (group: ContainerGroup) =>
    searching
      ? (activeSearchToggles?.get(group.key) ?? true)
      : isContainerGroupOpen(group, manualToggles, false);
  const anyComposeOpen = composeGroups.some(isGroupOpen);

  const toggleGroup = (group: ContainerGroup) => {
    const currentlyOpen = isGroupOpen(group);
    if (searching) {
      setSearchToggles((current) => {
        const next = new Map(current.needle === needle ? current.map : undefined);
        next.set(group.key, !currentlyOpen);
        return { needle, map: next };
      });
      return;
    }
    setManualToggles((current) => {
      const next = new Map(current);
      next.set(group.key, !currentlyOpen);
      return next;
    });
  };

  const toggleAllCompose = () => {
    const targetOpen = !anyComposeOpen;
    if (searching) {
      setSearchToggles(() => {
        const next = new Map<string, boolean>();
        for (const group of composeGroups) next.set(group.key, targetOpen);
        return { needle, map: next };
      });
      return;
    }
    setManualToggles((current) => {
      const next = new Map(current);
      for (const group of composeGroups) next.set(group.key, targetOpen);
      return next;
    });
  };

  const toggleExpandItem = (id: string) => {
    setExpandedId((current) => (current === id ? null : id));
  };

  const clearAllFilters = () => {
    setQuery("");
    setFilter(null);
    setSourceFilter("all");
  };

  const coverage =
    data.statsCandidates !== undefined && data.statsRead !== undefined
      ? ` · 已读取 ${data.statsRead} / ${data.statsCandidates} 个运行中容器的资源`
      : "";

  return (
    <div
      className={`live-docker${isCompact ? " is-compact" : ""}`}
      onPointerEnter={() => setPointerInside(true)}
      onPointerLeave={() => setPointerInside(false)}
    >
      {data.items.length > 0 && (
        <div className="live-docker__controls-stack">
          <div className="workspace-live__toolbar live-docker__toolbar-top">
            <M3SearchBar
              className="workspace-live__search"
              label="搜索容器"
              placeholder="搜索容器名、Compose 项目、镜像或 ID"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onClear={() => setQuery("")}
            />
            <div className="live-docker__toolbar-actions">
              <M3Select
                label="排序方式"
                hideLabel
                className="live-docker__sort-select"
                value={sortKey}
                onChange={(event) => setSortKey(event.target.value as ContainerSortKey)}
                options={sortOptions}
              />
              {composeGroups.length > 0 && (
                <Button variant="quiet" onClick={toggleAllCompose}>
                  <Icon name={anyComposeOpen ? "unfoldLess" : "unfoldMore"} size={16} />
                  {anyComposeOpen ? "全部折叠" : "全部展开"}
                </Button>
              )}
            </div>
          </div>

          <div className="workspace-live__toolbar live-docker__toolbar-filters">
            <div className="workspace-live__filters" role="group" aria-label="按状态筛选容器">
              <M3Chip selected={filter === null} onClick={() => setFilter(null)}>
                全部 {data.items.length}
              </M3Chip>
              {healthFilters.map((option) => (
                <M3Chip
                  key={option.id}
                  className={`live-filter live-filter--${option.id}${option.id === "problem" && counts.problem > 0 ? " has-alert" : ""}`}
                  selected={filter === option.id}
                  onClick={() => setFilter(filter === option.id ? null : option.id)}
                >
                  {option.label} {counts[option.id]}
                </M3Chip>
              ))}
            </div>

            {hasBothSources && (
              <div className="live-docker__source-filters" role="group" aria-label="按来源筛选容器">
                <M3Chip
                  leadingIcon={<Icon name="layers" size={15} />}
                  selected={effectiveSource === "compose"}
                  onClick={() => setSourceFilter(effectiveSource === "compose" ? "all" : "compose")}
                >
                  Compose {composeProjectCount} 组
                </M3Chip>
                <M3Chip
                  leadingIcon={<Icon name="cube" size={15} />}
                  selected={effectiveSource === "standalone"}
                  onClick={() => setSourceFilter(effectiveSource === "standalone" ? "all" : "standalone")}
                >
                  独立 {standaloneTotalCount} 个
                </M3Chip>
              </div>
            )}

            <span className="workspace-live__summary">
              Engine {data.engineId}
              {data.truncated ? " · 已达 512 个上限" : ""}
              {coverage}
              {holding ? " · 顺序已固定" : ""}
            </span>
          </div>
        </div>
      )}

      {composeGroups.length > 0 && (
        <section className="live-docker__section" aria-label="Compose 项目组">
          <header className="live-docker__section-head">
            <div className="live-docker__section-title">
              <Icon name="layers" size={16} />
              <h4>Compose 项目</h4>
              <span className="live-docker__section-meta">
                {composeGroups.length} 组 · {composeContainerTotal} 个容器
              </span>
            </div>
          </header>
          <div className="live-docker__stacks">
            {composeGroups.map((group) => {
              const open = isGroupOpen(group);
              return (
                <ComposeStackCard
                  key={group.key}
                  group={group}
                  open={open}
                  compact={isCompact}
                  rates={rates}
                  expandedId={expandedId}
                  copiedId={copiedId}
                  onToggleGroup={() => toggleGroup(group)}
                  onToggleExpand={toggleExpandItem}
                  onCopyId={copyId}
                />
              );
            })}
          </div>
        </section>
      )}

      {standaloneGroup && standaloneGroup.items.length > 0 && (
        <section className="live-docker__section" aria-label="独立容器">
          <header className="live-docker__section-head">
            <div className="live-docker__section-title">
              <Icon name="cube" size={16} />
              <h4>独立容器</h4>
              <span className="live-docker__section-meta">
                {standaloneGroup.items.length} 个
                {standaloneGroup.problemCount > 0 ? ` · ${standaloneGroup.problemCount} 异常` : ""}
                {standaloneGroup.cpuPercent !== null ? ` · CPU ${standaloneGroup.cpuPercent.toFixed(1)}%` : ""}
                {standaloneGroup.memoryBytes !== null ? ` · 内存 ${formatBytes(standaloneGroup.memoryBytes)}` : ""}
              </span>
              {standaloneGroup.partialStats && (
                <span
                  className="live-stack__partial"
                  title={`受单次采样上限轮换影响，独立容器中 ${standaloneGroup.sampledRunningCount}/${standaloneGroup.expectedStatsCount} 个运行中容器有资源读数`}
                >
                  部分采样 {standaloneGroup.sampledRunningCount}/{standaloneGroup.expectedStatsCount}
                </span>
              )}
            </div>
            {!isCompact && (
              <M3SegmentedControl
                size="sm"
                aria-label="独立容器视图"
                value={standaloneLayout}
                onChange={changeStandaloneLayout}
                options={[
                  { value: "grid", label: "网格", icon: <Icon name="grid" size={15} /> },
                  { value: "list", label: "列表", icon: <Icon name="list" size={15} /> }
                ]}
              />
            )}
          </header>

          {isCompact ? (
            <div className="live-solo-surface">
              <CompactContainerList
                items={standaloneGroup.items}
                project={null}
                rates={rates}
                expandedId={expandedId}
                copiedId={copiedId}
                onToggleExpand={toggleExpandItem}
                onCopyId={copyId}
              />
            </div>
          ) : standaloneLayout === "grid" ? (
            <StandaloneCardGrid
              items={standaloneGroup.items}
              rates={rates}
              expandedId={expandedId}
              copiedId={copiedId}
              onToggleExpand={toggleExpandItem}
              onCopyId={copyId}
            />
          ) : (
            <div className="live-solo-surface">
              <AlignedContainerTable
                items={standaloneGroup.items}
                project={null}
                rates={rates}
                expandedId={expandedId}
                copiedId={copiedId}
                onToggleExpand={toggleExpandItem}
                onCopyId={copyId}
                ariaLabel="独立容器列表"
              />
            </div>
          )}
        </section>
      )}

      {!data.items.length && <p className="workspace-live__empty">已连接 Docker Engine，本次查询确实没有容器。</p>}
      {data.items.length > 0 && !visibleItems.length && (
        <div className="live-docker__empty-filter">
          <p className="workspace-live__empty">
            {searching
              ? `没有匹配“${query.trim()}”的容器。`
              : filter
                ? `没有处于“${healthFilters.find((option) => option.id === filter)?.label}”的容器。`
                : "当前筛选条件下没有容器。"}
          </p>
          <Button variant="quiet" onClick={clearAllFilters}>
            清除筛选
          </Button>
        </div>
      )}

      <LiveNote>
        <p>
          容器按 <code>com.docker.compose.project</code> 标签归入 Compose 项目组，其余归入独立容器；全部停止的 Compose 项目默认收起，搜索命中时自动展开。
        </p>
        <p>
          “—”表示没有取到，不是零。Docker CPU 按单核计数，可超过 100%。网络与磁盘是相邻两次查询之间的速率，所以第一次查询总是“—”，展开单行可查看累计收发与完整容器 ID。“需要关注”包括不健康、重启中和已失效的容器。
        </p>
        <p>
          {data.statsCandidates !== undefined
            ? "每次最多为 32 个运行中容器读取资源统计，优先最忙的并轮换其余；若组内存在未采样的运行中容器，会标注“部分采样”；内存与 docker stats 口径一致，不含可回收的文件缓存。"
            : "每次最多为 32 个运行中容器读取资源统计；内存是 Engine 原始使用量，升级设备端后与 docker stats 口径一致。"}
        </p>
      </LiveNote>
    </div>
  );
}
