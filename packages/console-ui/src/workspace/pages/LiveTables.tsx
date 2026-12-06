import React, { useMemo, useRef, useState } from "react";
import type { LiveProcess, LiveProcesses } from "@dsc/shared";
import { formatBytes, formatDate } from "../formatters";
import { M3SearchBar } from "../m3";
import { Button, Icon } from "../ui";
import { holdOrder, processDiskRate, sortProcesses, type ProcessSortKey } from "../livePresentation";

/** Measurement caveats are reference material: one click away, never in front of the numbers. */
export function LiveNote({ children }: { children: React.ReactNode }) {
  return <details className="workspace-live__note"><summary><Icon name="info" size={15} />口径说明</summary><div>{children}</div></details>;
}

const PAGE = 100;
/** How long a new sort order waits before it replaces the one on screen. */
const REORDER_MS = 5_000;

function SortHeader({ label, sortKey, sort, onSort, numeric = false, info }: { label: string; sortKey: ProcessSortKey; sort: { key: ProcessSortKey; descending: boolean }; onSort: (key: ProcessSortKey) => void; numeric?: boolean; info?: string }) {
  const active = sort.key === sortKey;
  return <th scope="col" data-align={numeric ? "end" : undefined} aria-sort={active ? (sort.descending ? "descending" : "ascending") : "none"}>
    <button type="button" className={`live-table__sort${active ? " is-active" : ""}`} onClick={() => onSort(sortKey)}>
      {label}
      <span className="live-table__sort-mark" aria-hidden="true">{active ? (sort.descending ? "↓" : "↑") : "↕"}</span>
    </button>
    {info ? <span className="live-table__info" title={info}><Icon name="info" size={13} /><span className="workspace-visually-hidden">{info}</span></span> : null}
  </th>;
}

/** A value with a thin bar under it; nothing is drawn for a value that was not read. */
export function BarValue({ text, ratio }: { text: string; ratio: number | null }) {
  return <span className="live-table__bar-value">
    {text}
    {ratio !== null ? <span className="live-table__bar" aria-hidden="true"><span style={{ width: `${Math.max(0, Math.min(1, ratio)) * 100}%` }} /></span> : null}
  </span>;
}

export function ProcessTable({ data }: { data: LiveProcesses }) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<{ key: ProcessSortKey; descending: boolean }>({ key: "cpu", descending: true });
  const [limit, setLimit] = useState(PAGE);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [pointerInside, setPointerInside] = useState(false);
  const order = useRef<{ ids: string[]; at: number; signature: string }>({ ids: [], at: 0, signature: "" });
  const needle = query.trim().toLowerCase();
  const matching = useMemo(() => data.items.filter((item) => `${item.name} ${item.pid}`.toLowerCase().includes(needle)), [data, needle]);
  const sorted = useMemo(() => sortProcesses(matching, sort.key, sort.descending), [matching, sort]);
  const signature = `${sort.key}:${sort.descending}:${needle}`;
  // Values refresh every tick; positions only when nobody is reading the rows
  // and the last reorder is old enough. A new sort or search applies at once.
  const holding = (pointerInside || expanded !== null) && order.current.signature === signature;
  const now = Date.now();
  if (!holding && (order.current.signature !== signature || now - order.current.at >= REORDER_MS)) {
    order.current = { ids: sorted.map((item) => item.id), at: now, signature };
  } else {
    order.current = { ...order.current, ids: holdOrder(order.current.ids, sorted.map((item) => item.id)) };
  }
  const byId = new Map(matching.map((item) => [item.id, item]));
  const rows = order.current.ids.map((id) => byId.get(id)).filter((item): item is LiveProcess => item !== undefined);
  const maxMemory = Math.max(0, ...data.items.map((item) => item.memoryBytes ?? 0));
  const maxDisk = Math.max(0, ...data.items.map((item) => processDiskRate(item) ?? 0));
  const changeSort = (key: ProcessSortKey) => setSort((current) => current.key === key ? { key, descending: !current.descending } : { key, descending: key !== "name" && key !== "pid" });
  return <>
    <div className="workspace-live__toolbar">
      <M3SearchBar className="workspace-live__search" label="搜索进程" placeholder="搜索名称或 PID" value={query} onChange={(event) => { setQuery(event.target.value); setLimit(PAGE); }} onClear={() => setQuery("")} />
      <span className="workspace-live__summary">
        系统共 {data.totalCount} 个进程，读取到 {data.items.length} 个{data.truncated ? "（已达采集上限）" : ""}
        {needle ? ` · 匹配 ${matching.length} 个` : ""}
        {holding ? " · 顺序已固定" : ""}
      </span>
    </div>
    {/* Hovering the table holds the order so a row cannot move under the pointer. */}
    <div className="workspace-live__table" onPointerEnter={() => setPointerInside(true)} onPointerLeave={() => setPointerInside(false)}>
      <table className="live-table" aria-label="进程">
        <thead><tr>
          <SortHeader label="进程" sortKey="name" sort={sort} onSort={changeSort} />
          <SortHeader label="PID" sortKey="pid" sort={sort} onSort={changeSort} numeric />
          <SortHeader label="CPU" sortKey="cpu" sort={sort} onSort={changeSort} numeric info="按整机容量归一化，满载为 100%" />
          <SortHeader label="GPU" sortKey="gpu" sort={sort} onSort={changeSort} numeric info="进程最繁忙的 GPU 引擎；不支持或无权限时显示为 —" />
          <SortHeader label="磁盘" sortKey="disk" sort={sort} onSort={changeSort} numeric info="读 + 写字节/秒，只计实际到达存储的 I/O；第一次查询和没有磁盘专用计数的平台显示为 —" />
          <SortHeader label="内存" sortKey="memory" sort={sort} onSort={changeSort} numeric info="RSS / 工作集；横条相对本次列表中占用最多的进程" />
          <SortHeader label="线程" sortKey="threads" sort={sort} onSort={changeSort} numeric />
        </tr></thead>
        <tbody>{rows.slice(0, limit).map((item) => {
          const open = expanded === item.id;
          return <React.Fragment key={item.id}>
            <tr className={open ? "is-expanded" : undefined}>
              <td><button type="button" className="live-table__expand" aria-expanded={open} onClick={() => setExpanded(open ? null : item.id)}><Icon name={open ? "chevron" : "chevronRight"} size={14} /><span>{item.name}</span></button></td>
              <td data-align="end" className="live-table__mono">{item.pid}</td>
              <td data-align="end">{item.cpuPercent === null ? "—" : <BarValue text={`${item.cpuPercent.toFixed(1)}%`} ratio={item.cpuPercent / 100} />}</td>
              <td data-align="end">{item.gpuPercent == null ? "—" : <BarValue text={`${item.gpuPercent.toFixed(1)}%`} ratio={item.gpuPercent / 100} />}</td>
              <td data-align="end">{processDiskRate(item) == null ? "—" : <BarValue text={`${formatBytes(processDiskRate(item))}/s`} ratio={maxDisk ? (processDiskRate(item) ?? 0) / maxDisk : null} />}</td>
              <td data-align="end">{item.memoryBytes === null ? "—" : <BarValue text={formatBytes(item.memoryBytes)} ratio={maxMemory ? item.memoryBytes / maxMemory : null} />}</td>
              <td data-align="end">{item.threads ?? "—"}</td>
            </tr>
            {open && <tr className="live-table__detail"><td colSpan={7}>
              <dl>
                <div><dt>父进程 PID</dt><dd className="live-table__mono">{item.parentPid ?? "—"}</dd></div>
                <div><dt>磁盘读 / 写</dt><dd>{item.diskReadBytesPerSec == null ? "—" : `${formatBytes(item.diskReadBytesPerSec)}/s`} / {item.diskWriteBytesPerSec == null ? "—" : `${formatBytes(item.diskWriteBytesPerSec)}/s`}</dd></div>
                <div><dt>状态</dt><dd>{item.status ?? "—"}</dd></div>
                <div><dt>启动时间</dt><dd>{item.startedAt ? formatDate(item.startedAt) : "—"}</dd></div>
              </dl>
            </td></tr>}
          </React.Fragment>;
        })}</tbody>
      </table>
    </div>
    {!rows.length && <p className="workspace-live__empty">{needle ? `没有名称或 PID 包含“${query.trim()}”的进程。` : "本次快照中没有可显示的进程。"}</p>}
    {rows.length > limit && <div className="workspace-live__more"><Button variant="quiet" onClick={() => setLimit(limit + PAGE)}>再显示 {Math.min(PAGE, rows.length - limit)} 个</Button><span>已显示 {limit} / {rows.length}</span></div>}
    <LiveNote>“—”表示没有读到，不是零：受保护或采集中退出的进程可能无法读取。CPU 按整机容量归一化（满载为 100%），GPU 是该进程最繁忙引擎的占用率；磁盘是相邻两次查询之间实际读写存储的速率（Windows 没有只计磁盘的进程计数，显示为 —）；内存为 RSS / 工作集。鼠标停在表格上或展开某一行时，行的顺序保持不动；否则最多每 5 秒按排序重新排列一次。</LiveNote>
  </>;
}
