import React, { useCallback, useEffect, useState } from "react";
import type { AlertChangedEvent, ConsoleAlertsPort } from "@dsc/shared";
import { useWorkspace } from "../../WorkspaceContext";
import { Button, Icon } from "../../ui";
import { EmptyState, ErrorSurface } from "../shared";

/** Mount no alert data, admin drafts or one-time credentials in offline mode. */
export function AlertBoundary({ children, quiet = false }: {
  children: (port: ConsoleAlertsPort) => React.ReactNode;
  quiet?: boolean;
}) {
  const { snapshot, alerts } = useWorkspace();
  const live = snapshot?.source === "live" && snapshot.session.authenticated;
  if (!live || !alerts) return quiet ? null : <EmptyState title="告警中心需要在线连接" detail="请先登录支持告警功能的中枢。" />;
  return <Enabled port={alerts} quiet={quiet}>{children}</Enabled>;
}

function Enabled({ port, quiet, children }: {
  port: ConsoleAlertsPort;
  quiet: boolean;
  children: (port: ConsoleAlertsPort) => React.ReactNode;
}) {
  const [flags, setFlags] = useState<{ enabled: boolean; notifications?: boolean; ingest?: boolean }>();
  const [enabled, setEnabled] = useState<boolean | "error" | null>(null);
  useEffect(() => {
    if (enabled !== null) return;
    let active = true;
    void port.getCapabilities().then((result) => {
      if (active) { setEnabled(result.enabled); setFlags(result); }
    }, () => {
      if (active) setEnabled("error");
    });
    return () => { active = false; };
  }, [enabled, port]);
  if (enabled === true) return <>
    {!quiet && flags?.notifications === false && <p role="status">通知外发已关闭，告警仍会记录。</p>}
    {!quiet && flags?.ingest === false && <p role="status">外部接入已关闭。</p>}
    {children(port)}
  </>;
  if (quiet) return null;
  if (enabled === null) return <p role="status">正在连接告警中心…</p>;
  if (enabled === "error") return <ErrorSurface title="无法连接告警中心" detail="请检查网络与登录状态。" onRetry={() => setEnabled(null)} />;
  return <EmptyState title="中枢未启用告警" detail="请检查中枢版本及 DSC_ALERTS_ENABLED 开关。"
    action={<Button onClick={() => setEnabled(null)}>重新检查</Button>} />;
}

/** Event payloads are invalidations, never replacements for an authenticated read. */
export function useAlertRead<T>(port: ConsoleAlertsPort, read: () => Promise<T>) {
  const [value, setValue] = useState<T>();
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let disposed = false;
    let running = false;
    let pending = false;
    let timer: number | undefined;
    const revisions = new Map<string, number>();
    const load = async () => {
      if (disposed || document.hidden) return;
      if (running) { pending = true; return; }
      running = true;
      try {
        const next = await read();
        if (!disposed) { setValue(next); setFailed(false); }
      } catch {
        if (!disposed) setFailed(true);
      } finally {
        running = false;
        if (!disposed && pending) { pending = false; schedule(); }
      }
    };
    const schedule = (event?: AlertChangedEvent) => {
      if (event) {
        if (event.schemaVersion !== 1 || (revisions.get(event.incidentId) ?? 0) >= event.revision) return;
        if (revisions.size >= 1000) revisions.clear();
        revisions.set(event.incidentId, event.revision);
      }
      if (!document.hidden && timer === undefined) {
        timer = window.setTimeout(() => { timer = undefined; void load(); }, 350);
      }
    };
    const unsubscribe = port.subscribe?.(schedule);
    const poll = window.setInterval(() => void load(), port.subscribe ? 60000 : 15000);
    const resume = () => schedule();
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("online", resume);
    void load();
    return () => {
      disposed = true;
      unsubscribe?.();
      window.clearTimeout(timer);
      window.clearInterval(poll);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("online", resume);
    };
  }, [port, read, refresh]);
  return { value, failed, reload: () => setRefresh((n) => n + 1) };
}

export function AlertSummary({ deviceId }: { deviceId?: string }) {
  return <AlertBoundary quiet>{(port) => <Summary port={port} deviceId={deviceId} />}</AlertBoundary>;
}

function Summary({ port, deviceId }: { port: ConsoleAlertsPort; deviceId?: string }) {
  const { navigate } = useWorkspace();
  const read = useCallback(async () => {
    if (deviceId) {
      const { items } = await port.listIncidents({ deviceId, status: "firing", limit: "1" });
      return items.length ? `本设备有活跃告警 · ${items[0].title}` : null;
    }
    const { active, unacknowledged, critical } = await port.getSummary();
    return active ? `中枢告警 · ${active} 条活跃 · ${critical} 条严重 · ${unacknowledged} 条未确认` : null;
  }, [port, deviceId]);
  const { value, failed } = useAlertRead(port, read);
  if (!value || failed) return null;
  return <button type="button" className="alert-summary" onClick={() => navigate({ kind: "alerts", deviceId })}>
    <Icon name="warning" /><span>{value}</span><Icon name="arrow" />
  </button>;
}
