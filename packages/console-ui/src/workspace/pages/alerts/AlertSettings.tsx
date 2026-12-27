import React, { useEffect, useState } from "react";
import type { AlertAdminPort } from "../../../services/adapter";
import { useWorkspace } from "../../WorkspaceContext";
import { M3Checkbox, M3Chip, M3Dialog, M3Select, M3Switch, M3TextField } from "../../m3";
import { Button, CopyButton, Icon, Surface } from "../../ui";
import { ErrorSurface } from "../shared";
import { AlertBoundary } from "./AlertBoundary";
import { fieldsFor, initialValue, payload, sections, type Field, type Operation, type Resource, type Section } from "./adminForms";

export function AlertSettings() {
  const { alertAdmin } = useWorkspace();
  if (!alertAdmin) return <p>请在网页控制台管理告警与通知。</p>;
  return <AlertBoundary>{() => <Settings admin={alertAdmin} />}</AlertBoundary>;
}

function Settings({ admin }: { admin: AlertAdminPort }) {
  const [section, setSection] = useState<Section>("settings");
  const [source, setSource] = useState<Resource>();
  const openKeys = (item: Resource) => {
    setSource(item);
    setSection("keys");
  };
  return <div className="alert-center">
    <div className="alert-tools">
      {(Object.keys(sections) as Section[]).filter((key) => key !== "keys").map((key) =>
        <M3Chip key={key} selected={key === section || (section === "keys" && key === "sources")}
          onClick={() => setSection(key)}>{sections[key]}</M3Chip>)}
    </div>
    <Management key={section} section={section} source={source} admin={admin} openKeys={openKeys} back={() => setSection("sources")} />
  </div>;
}

const nouns: Partial<Record<Section, string>> = {
  sources: "来源", keys: "密钥", channels: "渠道", routes: "路由", rules: "规则", silences: "静默"
};

function Management({ section, admin, openKeys, source, back }: {
  section: Section; admin: AlertAdminPort; openKeys: (item: Resource) => void; source?: Resource; back: () => void;
}) {
  const [op, setOp] = useState<Operation>();
  const [version, setVersion] = useState(0);
  const [rows, setRows] = useState<Resource[]>();
  const [error, setError] = useState(false);
  const [channels, setChannels] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");
  const [token, setToken] = useState("");
  const path = section === "keys" ? `sources/${source?.id}/keys` : section;
  const noun = nouns[section];
  const reload = () => setVersion((n) => n + 1);
  useEffect(() => {
    let active = true;
    const load = async () => {
      const single = section === "settings" || section === "health";
      const entries = single ? [await admin.read<Resource>(path)] : (await admin.read<{ items: Resource[] }>(path)).items;
      if (section === "routes") {
        const choices = await admin.read<{ items: Resource[] }>("channels");
        if (active) setChannels(Object.fromEntries(choices.items.map((item) => [item.id, String(item.name)])));
      }
      if (active) { setRows(entries); setError(false); }
    };
    void load().catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [admin, path, section, version]);

  const saved = (result: Record<string, unknown>) => {
    if (section === "keys" && typeof result?.token === "string") setToken(result.token);
    if (op?.path.endsWith("/test")) {
      setNotice((result.ok ? "渠道测试成功" : "渠道测试失败") + " · " + String(result.code));
    } else if (op?.fields === "preview") {
      setNotice(`模拟结果 · ${result.decision} · 入队 ${result.queuedCount} · 延迟 ${result.deferredCount} · 抑制 ${result.suppressedCount} · ${result.reason ?? "匹配成功"}`);
    } else {
      setNotice("已完成操作");
      reload();
    }
    setOp(undefined);
  };

  return <Surface className="alert-panel">
    <div className="alert-tools">
      {section === "keys" && <Button variant="text" onClick={back}><Icon name="back" />{String(source?.displayName)}</Button>}
      <h3>{sections[section]}</h3>
      <Button variant="text" onClick={reload}>刷新</Button>
      {noun && <Button variant="primary" onClick={() => setOp({ title: "新建" + noun, method: "POST", path, fields: section })}>
        <Icon name="add" size={16} />新建{noun}
      </Button>}
      {section === "routes" && <Button onClick={() => setOp({ title: "预览路由", path: "routes/preview", method: "POST", fields: "preview" })}>预览路由</Button>}
    </div>
    {section === "settings" && <p>中枢环境开关优先。请先创建来源和密钥，再为需要通知的事件配置渠道与路由。</p>}
    {section === "keys" && <p>仅授予所需权限。创建或轮换后，密钥仅显示一次。</p>}
    {section === "rules" && <p>规则由中枢持续评估，与本地设备健康提示独立。设备 ID 留空时匹配所有设备。</p>}
    {notice && <p role="status">{notice}</p>}
    {error ? <ErrorSurface title="加载失败" detail="请检查登录状态或网络连接。" onRetry={reload} />
      : !rows ? <p role="status">正在加载…</p> : rows.length === 0 ? <p>暂无记录</p> : rows.map((item) => {
        const target = section + "/" + item.id;
        const label = String(item.displayName ?? item.name ?? item.reason ?? item.action ?? item.event ?? sections[section]);
        const internal = section === "sources" && item.id === "00000000-0000-4000-8000-000000000001";
        const command = (title: string, suffix: string, warning: string) => setOp({
          title, path: target + "/" + suffix, method: "POST", warning: warning + " · " + label
        });
        return <div key={item.id ?? section} className="alert-event">
          <div className="alert-tools">
            <strong>{label}</strong>
            {typeof item.enabled === "boolean" && (item.enabled ? "已启用" : "已停用")}
            {item.id && <CopyButton text={item.id} label="复制 ID" />}
            {internal && <span>中枢内部来源</span>}
            {!internal && ["sources", "channels", "routes", "rules", "settings"].includes(section) &&
              <Button onClick={() => setOp({ title: "编辑" + (noun ?? "开关"), path: section === "settings" ? section : target,
                method: "PUT", fields: section, initial: item })}>编辑</Button>}
            {section === "sources" && !internal && <Button onClick={() => openKeys(item)}>管理密钥</Button>}
            {section === "keys" && !item.revokedAt && <>
              <Button onClick={() => command("轮换密钥", "rotate", "旧密钥将立即失效，请同步更新接入方")}>轮换</Button>
              <Button variant="danger" onClick={() => command("撤销密钥", "revoke", "撤销后使用该密钥的请求将失败")}>撤销</Button>
            </>}
            {section === "silences" && <Button variant="danger" onClick={() => setOp({
              title: "取消静默", method: "DELETE", path: target, warning: "匹配该静默的后续通知将恢复 · " + label
            })}>取消静默</Button>}
            {section === "channels" && <Button onClick={() => command("测试渠道", "test", "将向该渠道发送一条真实测试消息")}>测试渠道</Button>}
            {section === "deliveries" && item.status === "dead" &&
              <Button onClick={() => command("重试投递", "retry", "该操作可能重复发送消息")}>重试投递</Button>}
          </div>
          {section === "health" && <>
            {item.redisDegraded === true && <p role="alert">Redis 不可用，已切换到本机保守限流。</p>}
            {item.stalled === true && <p role="alert">通知投递可能停滞，请检查中枢后台任务和渠道连接。</p>}
            {Number(item.dead) > 0 && <p role="alert">存在投递失败的死信，请在投递记录中核对原因后重试。</p>}
          </>}
          <Facts item={item} section={section} />
          {section === "deliveries" && <DeliveryHistory admin={admin} path={target} />}
        </div>;
      })}
    {op && <Editor admin={admin} op={op} channels={channels} close={() => setOp(undefined)} saved={saved} />}
    <M3Dialog open={!!token} onClose={() => setToken("")} dismissible={false} headline="请安全保存接入密钥"
      actions={<><CopyButton text={token} label="复制密钥" /><Button variant="primary" onClick={() => setToken("")}>已保存，关闭</Button></>}>
      <p>关闭后无法再次查看。请勿写入代码、日志或共享文档。</p>
      <code className="alert-credential">{token}</code>
    </M3Dialog>
  </Surface>;
}

const labels: Record<string, string> = {
  ingestEnabled: "接入", notificationsEnabled: "外发通知", slug: "来源标识", defaultNotify: "默认通知",
  maxSeverity: "最高等级", scopes: "权限", expiresAt: "过期时间", lastUsedAt: "上次使用", revokedAt: "已撤销",
  kind: "类型", priority: "优先级", routeTag: "路由标签", cooldownSeconds: "冷却（秒）", channels: "渠道",
  startsAt: "开始", endsAt: "结束", incidentId: "事故", deviceId: "设备", service: "服务", sourceId: "来源",
  environment: "环境", metric: "指标", threshold: "触发阈值", recoveryThreshold: "恢复阈值", notify: "请求通知",
  accepted: "已接收", replayed: "幂等重放", rejected: "拒绝接入", limited: "触发限流", taskFailures: "后台任务失败",
  lastScanAt: "最近到期扫描", lastPollAt: "最近投递轮询", stalled: "投递停滞", redisDegraded: "限流降级",
  oldestPendingSeconds: "最长积压（秒）",
  active: "活跃", pending: "等待投递", dead: "死信", delivered: "已投递", oldestPendingAt: "最早待投递",
  status: "状态", attempts: "尝试次数", channelId: "渠道", nextAttemptAt: "下次处理", target: "目标", at: "时间"
};

function Facts({ item, section }: { item: Resource; section: Section }) {
  return <div className="alert-facts">
    {Object.entries(item).filter(([key, value]) => (Object.hasOwn(labels, key) || section === "health") && value != null)
      .map(([key, value]) => <small key={key}>{labels[key] ?? key} · {typeof value === "boolean" ? value ? "开" : "关"
        : typeof value === "object" ? JSON.stringify(value) : String(value)}</small>)}
  </div>;
}

function DeliveryHistory({ admin, path }: { admin: AlertAdminPort; path: string }) {
  const [history, setHistory] = useState("");
  const load = async () => {
    try {
      const result = await admin.read<{ history: { at: string; code: string }[] }>(path);
      setHistory(result.history.map((entry) => entry.at + " · " + entry.code).join("\n") || "暂无尝试");
    } catch { setHistory("无法读取投递详情"); }
  };
  return <><Button variant="text" onClick={() => void load()}>查看尝试历史</Button>
    {history && <p className="alert-description">{history}</p>}</>;
}

function Editor({ admin, op, channels, close, saved }: {
  admin: AlertAdminPort; op: Operation; channels: Record<string, string>; close: () => void; saved: (result: Record<string, unknown>) => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [kind, setKind] = useState(String(op.initial?.kind ?? "webhook"));
  const [replace, setReplace] = useState(false);
  const [quiet, setQuiet] = useState(Boolean((op.initial?.quietHours as { enabled?: boolean })?.enabled));
  const fields = fieldsFor(op, kind, replace, quiet, channels);
  const reauth = op.fields !== "silences" && op.fields !== "preview" && op.method !== "DELETE";
  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (pending) return;
    const form = new FormData(e.currentTarget);
    setPending(true);
    try {
      const body = payload(fields, form);
      const result = await admin.write<Record<string, unknown>>(op.path, op.method, body, String(form.get("reauth") ?? ""));
      saved(result);
    } catch (reason) {
      const status = (reason as { status?: number })?.status;
      setError(reason instanceof Error && reason.message === "silence_target_required" ? "请指定至少一个静默范围。" :
        status === 403 ? "身份验证未通过，请确认访问密钥并重试。" :
        status === 409 ? "操作与当前配置冲突，请刷新后重试。" : "操作失败，请核对输入格式、中枢开关和网络连接。");
    } finally { setPending(false); }
  };
  return <M3Dialog open headline={op.title} onClose={close} dismissible={!pending} danger={!!op.warning} className="alert-editor">
    <form method="post" className="alert-editor-form" autoComplete="off" onSubmit={submit}>
      {op.warning && <p>{op.warning}</p>}
      {op.fields === "channels" && op.initial &&
        <M3Switch label="替换渠道配置与凭据" checked={replace} onCheckedChange={setReplace} />}
      {op.fields === "silences" && <p>至少填写一个匹配条件。多项条件需同时满足。</p>}
      {fields.map((field) => <Control key={field.name.startsWith("config.") ? kind + field.name : field.name}
        field={field} initial={initialValue(op.initial, field)}
        locked={!!op.initial && (field.name === "slug" || field.name === "kind")}
        changed={field.name === "kind" ? setKind : field.name === "quietHours.enabled" ? (value) => setQuiet(value === "true") : undefined} />)}
      {reauth && <M3TextField name="reauth" type="password" autoComplete="new-password" label="重新验证控制台访问密钥" required />}
      {error && <p role="alert">{error}</p>}
      <div className="alert-tools"><Button variant="text" disabled={pending} onClick={close}>取消</Button>
        <Button type="submit" variant={op.warning ? "danger" : "primary"} disabled={pending}>{pending ? "提交中…" : op.title}</Button>
      </div>
    </form>
  </M3Dialog>;
}

function Control({ field, initial, changed, locked }: {
  field: Field; initial: string; changed?: (value: string) => void; locked: boolean;
}) {
  const [selected, setSelected] = useState(initial);
  const [values, setValues] = useState(initial ? initial.split(",") : []);
  const { name, type, label } = field;
  const options = Object.entries(field.options ?? {}).map(([value, text]) => ({ value, label: text }));
  const change = (value: string) => { setSelected(value); changed?.(value); };
  if (type === "multiple") return <fieldset><legend>{label}</legend>
    {!options.length && <span>请先创建通知渠道</span>}
    {options.map(({ value, label: option }) => <M3Checkbox key={value} label={option} checked={values.includes(value)}
      onCheckedChange={(checked) => setValues(checked ? [...values, value] : values.filter((x) => x !== value))} />)}
    {values.map((value) => <input key={value} type="hidden" name={name} value={value} />)}
  </fieldset>;
  if (type === "boolean") return <>
    <M3Switch label={label} checked={selected === "true"} onCheckedChange={(checked) => change(String(checked))} />
    <input type="hidden" name={name} value={selected} />
  </>;
  if (type === "select") return <>
    <M3Select label={label} value={selected} disabled={locked} options={options} onChange={(e) => change(e.target.value)} />
    <input type="hidden" name={name} value={selected} />
  </>;
  return <M3TextField name={name} label={label} supportingText={field.hint} required={field.required} readOnly={locked}
    defaultValue={initial} type={["labels", "list", "days"].includes(type) ? "text" : type}
    autoComplete={type === "password" ? "new-password" : "off"} step={type === "number" ? "any" : undefined} />;
}
