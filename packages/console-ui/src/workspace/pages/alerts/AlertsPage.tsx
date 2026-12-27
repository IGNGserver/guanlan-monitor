import React, { useCallback, useState } from "react";
import type { AlertIncident, AlertSeverity, ConsoleAlertsPort } from "@dsc/shared";
import { useWorkspace } from "../../WorkspaceContext";
import { M3Chip, M3Dialog, M3Select, M3TextField } from "../../m3";
import { Button, CopyButton, Icon, Surface } from "../../ui";
import { formatPreciseDateTime as date } from "../../formatters";
import { EmptyState, ErrorSurface, PageIntro } from "../shared";
import { AlertBoundary, useAlertRead } from "./AlertBoundary";

const severity: Record<AlertSeverity, string> = { info: "信息", warning: "警告", error: "错误", critical: "严重", emergency: "紧急" };
const status = { firing: "活跃", resolved: "已恢复", expired: "已过期" };
const actions = { ack: "确认", unack: "取消确认", silence: "静默一小时", resolve: "手动关闭" };
const events: Record<string, string> = {
  fired: "首次触发", repeated: "再次触发", updated: "更新", heartbeat: "心跳", severity_changed: "等级变化",
  acknowledged: "已确认", unacknowledged: "取消确认", ack_expired: "确认到期", silenced: "已静默",
  unsilenced: "解除静默", resolved: "恢复", expired: "到期"
};
const decisions: Record<string, string> = {
  sending: "发送中", cancelled: "已取消", suppressed: "未发送", queued: "已排队", deferred: "延迟发送", mixed: "部分排队", delivered: "已投递", failed: "投递失败", dead: "投递失败"
};

export function AlertsPage() {
  const { route } = useWorkspace();
  if (route.kind !== "alerts") return null;
  const { incidentId, deviceId } = route;
  return <div className="workspace-page alert-center">
    <AlertBoundary>{(port) => incidentId
      ? <IncidentDetail key={incidentId} port={port} id={incidentId} />
      : <Directory key={deviceId} port={port} deviceId={deviceId} />}
    </AlertBoundary>
  </div>;
}

function Directory({ port, deviceId }: { port: ConsoleAlertsPort; deviceId?: string }) {
  const { openSettings, alertAdmin } = useWorkspace();
  const [filters, setFilters] = useState<Record<string, string>>({ status: "firing", deviceId: deviceId ?? "" });
  const [previous, setPrevious] = useState<string[]>([]);
  const filter = (name: string, value: string) => {
    setFilters((current) => ({ ...current, [name]: value }));
    setPrevious([]);
  };
  const query = Object.fromEntries(Object.entries({ ...filters, cursor: previous.at(-1) ?? "" }).filter(([, value]) => value));
  const apply = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    for (const field of ["deviceId", "service", "environment", "sourceId"]) filter(field, String(form.get(field) ?? "").trim());
  };
  return <>
    <PageIntro title="告警中心" description="中枢接收的外部事件与设备规则告警。"
      actions={alertAdmin && <Button onClick={() => openSettings("alerts")}><Icon name="settings" size={16} />告警与通知</Button>} />
    <div className="alert-tools">
      {Object.entries(status).map(([key, label]) => <M3Chip key={key} selected={filters.status === key}
        onClick={() => filter("status", key)}>{label}</M3Chip>)}
      <M3Select label="严重程度" value={filters.severity ?? ""} onChange={(e) => filter("severity", e.target.value)}
        options={[{ value: "", label: "全部等级" }, ...Object.entries(severity).map(([value, label]) => ({ value, label }))]} />
      <M3Select label="确认状态" value={filters.acknowledged ?? ""} onChange={(e) => filter("acknowledged", e.target.value)}
        options={[{ value: "", label: "全部" }, { value: "false", label: "未确认" }, { value: "true", label: "已确认" }]} />
      <M3Chip selected={!!filters.silenced} onClick={() => filter("silenced", filters.silenced ? "" : "true")}>仅静默</M3Chip>
    </div>
    <details open={deviceId ? true : undefined}>
      <summary>按来源、服务、环境或设备筛选</summary>
      <form className="alert-tools" onSubmit={apply}>
        <M3TextField name="sourceId" label="来源 ID" />
        <M3TextField name="service" label="服务名称" />
        <M3TextField name="environment" label="环境" />
        <M3TextField name="deviceId" label="设备 ID" defaultValue={deviceId} />
        <Button type="submit">应用筛选</Button>
      </form>
    </details>
    <Results port={port} key={JSON.stringify(query)} search={JSON.stringify(query)}
      back={previous.length ? () => setPrevious(previous.slice(0, -1)) : undefined}
      forward={(cursor) => setPrevious([...previous, cursor])} />
  </>;
}

function Results({ port, search, back, forward }: {
  port: ConsoleAlertsPort; search: string; back?: () => void; forward: (cursor: string) => void;
}) {
  const { navigate } = useWorkspace();
  const read = useCallback(async () => {
    const [page, summary] = await Promise.all([port.listIncidents(JSON.parse(search)), port.getSummary()]);
    return { ...page, summary };
  }, [port, search]);
  const { value, failed, reload } = useAlertRead(port, read);
  if (failed) return <ErrorSurface title="无法查询告警" detail="请检查筛选条件与网络连接。" onRetry={reload} />;
  if (!value) return <p role="status">正在查询告警…</p>;
  const { items, summary, nextCursor } = value;
  return <>
    <div className="alert-tools">
      <strong>全站活跃 {summary.active}</strong><span>严重 {summary.critical}</span>
      <span>未确认 {summary.unacknowledged}</span><span>已静默 {summary.silenced}</span>
      <Button variant="text" onClick={reload}><Icon name="refresh" size={16} />刷新</Button>
    </div>
    {!items.length && <EmptyState title="暂无匹配告警" detail="收到符合条件的告警后，会自动更新此列表。" />}
    <div className="alert-list">{items.map((item) =>
      <button key={item.incidentId} type="button" className="alert-entry"
        onClick={() => navigate({ kind: "alerts", incidentId: item.incidentId })}>
        <Severity item={item} />
        <span><strong>{item.title}</strong><small>{item.service} · {item.environment} · {item.deviceId || "未关联设备"}</small></span>
        <span>{item.acknowledged ? "已确认" : "未确认"}{item.silenced && " · 已静默"}{item.notificationIntent?.notify === false && " · 只记录"}
          <small>{date(item.lastChangedAt)} · {item.occurrenceCount} 次</small></span>
        <Icon name="chevronRight" />
      </button>)}</div>
    {(back || nextCursor) && <div className="alert-tools">
      <Button disabled={!back} onClick={back}>上一页</Button>
      <Button disabled={!nextCursor} onClick={() => nextCursor && forward(nextCursor)}>下一页</Button>
    </div>}
  </>;
}

function Severity({ item }: { item: AlertIncident }) {
  return <span className="alert-severity" data-level={item.severity}>
    <Icon name={item.severity === "info" ? "info" : "warning"} size={16} />{severity[item.severity] ?? item.severity}
  </span>;
}

function IncidentDetail({ port, id }: { port: ConsoleAlertsPort; id: string }) {
  const { navigate, openExternal, alertAdmin } = useWorkspace();
  const [confirm, setConfirm] = useState<{ action: keyof typeof actions; revision: number }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const read = useCallback(async () => {
    type Delivery = { status: string; attempts: number; updatedAt: string; revision: number };
    const [item, timeline, delivery] = await Promise.all([
      port.getIncident(id), port.getTimeline(id),
      alertAdmin?.read<{ items: Delivery[] }>(`incidents/${id}/notifications`).catch(() => null)
    ]);
    return { item, timeline: timeline.items, delivery };
  }, [port, alertAdmin, id]);
  const { value, failed, reload } = useAlertRead(port, read);
  const act = async () => {
    if (!confirm || pending) return;
    setPending(true);
    try {
      await port.act(id, confirm.action, confirm.revision);
      setError(false);
    } catch { setError(true); }
    finally { setPending(false); setConfirm(undefined); reload(); }
  };
  const back = <Button variant="text" onClick={() => navigate({ kind: "alerts" })}><Icon name="back" />告警列表</Button>;
  if (failed) return <>{back}<ErrorSurface title="无法读取告警" detail="请检查告警链接或重新连接。" onRetry={reload} /></>;
  if (!value) return <p role="status">正在读取详情…</p>;
  const { item, timeline } = value;
  const available: (keyof typeof actions)[] = [item.acknowledged ? "unack" : "ack", "silence", "resolve"];
  return <>
    <div className="alert-tools">{back}<Severity item={item} /><strong>{status[item.status] ?? item.status}</strong>
      {item.acknowledged && <span>已确认</span>}{item.silenced && <span>已静默</span>}
    </div>
    <PageIntro title={item.title} description={item.service + " · " + item.environment}
      actions={item.status === "firing" && available.map((action) =>
        <Button key={action} disabled={pending || (action === "silence" && item.silenced)}
          variant={action === "resolve" ? "danger" : "secondary"}
          onClick={() => setConfirm({ action, revision: item.revision })}>{actions[action]}</Button>)} />
    {error && <p role="alert">操作失败，告警状态可能已变化。请检查最新状态后重试。</p>}
    <div className="alert-columns">
      <Surface className="alert-panel">
        <h3>事故详情</h3>
        <p className="alert-description">{item.description || "暂无描述"}</p>
        <p>首次触发 {date(item.firstFiredAt)} · 累计 {item.occurrenceCount} 次</p>
        <p>最近上报 {date(item.lastSeenAt)}</p>
        {item.expiresAt && <p>到期时间 {date(item.expiresAt)}</p>}
        {item.resolvedAt && <p>结束时间 {date(item.resolvedAt)} · {item.resolution || item.resolutionReason}</p>}
        {item.acknowledgedAt && <p>确认时间 {date(item.acknowledgedAt)} · {item.ackComment}</p>}
        <p>来源 {item.sourceId}</p><p>事故 ID {id} <CopyButton text={id} label="复制 ID" /></p>
        <p>通知意愿 · {item.notificationIntent.notify ? item.notificationIntent.notifyOn.join("、") : "只记录"}</p>
        {item.deviceId && <Button onClick={() => navigate({ kind: "device", deviceId: item.deviceId! })}>{item.deviceId}<Icon name="arrow" /></Button>}
        {Object.entries(item.labels).map(([key, text]) => <small key={key}>{key} = {text}</small>)}
        {Object.entries(item.annotations).map(([key, text]) => <p key={key}>{key} · {text}</p>)}
        {item.links.filter((link) => /^https?:\/\//i.test(link.url)).map((link, index) =>
          <Button key={index} variant="text" title={link.url} onClick={() => void openExternal(link.url)}>{link.title}<Icon name="external" size={16} /></Button>)}
      </Surface>
      <Surface className="alert-panel">
        {alertAdmin && <>
          <h3>实际投递记录</h3>
          {value.delivery?.items.length ? value.delivery.items.map((job, index) => <small key={index}>
            第 {job.revision} 版 · {decisions[job.status] ?? job.status} · 已尝试 {job.attempts} 次 · {date(job.updatedAt)}
          </small>) : <p>{value.delivery ? "暂无投递任务" : "无法读取投递记录"}</p>}
        </>}
        <h3>事件与通知决策</h3>
        {timeline.map((event) => <div key={event.id} className="alert-event">
          <strong>{events[event.type] ?? event.type} · 第 {event.revision} 版</strong>
          <small>{date(event.receivedAt)} · {decisions[event.notification.status] ?? event.notification.status}
            {event.notification.reason && " · " + event.notification.reason}</small>
        </div>)}
      </Surface>
    </div>
    <M3Dialog open={!!confirm} onClose={() => setConfirm(undefined)} headline={confirm ? actions[confirm.action] : ""}
      danger={confirm?.action === "resolve"} dismissible={!pending}
      actions={<><Button variant="text" disabled={pending} onClick={() => setConfirm(undefined)}>取消</Button>
        <Button variant={confirm?.action === "resolve" ? "danger" : "primary"} disabled={pending} onClick={() => void act()}>确定</Button></>}>
      仅操作本次事故「{item.title}」。{confirm?.action === "resolve" ? "关闭后再次触发将创建新事故。" : "不会改变事故的生命周期。"}
    </M3Dialog>
  </>;
}
