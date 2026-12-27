export const sections = {
  settings: "全局开关", sources: "接入来源", keys: "接入密钥", channels: "通知渠道",
  routes: "路由与免打扰", silences: "静默与维护", rules: "设备阈值", deliveries: "投递记录",
  health: "运行状态", audit: "管理审计"
};
export type Section = keyof typeof sections;
export type Resource = Record<string, unknown> & { id: string };
export type Operation = {
  title: string;
  path: string;
  method: "PUT" | "POST" | "DELETE";
  fields?: Section | "preview";
  initial?: Resource;
  warning?: string;
};

const levels = { info: "信息", warning: "警告", error: "错误", critical: "严重", emergency: "紧急" };
const providers = {
  webhook: "Webhook", telegram: "Telegram", ntfy: "ntfy", bark: "Bark", smtp: "SMTP",
  wecom: "企业微信", feishu: "飞书", dingtalk: "钉钉"
};
const scopes = {
  "alerts:write": "上报告警", "alerts:read": "查询", "alerts:ack": "确认", "alerts:silence": "静默",
  "notifications:request": "请求通知", "notifications:read": "查询通知", "notifications:route": "指定路由标签",
  "notifications:bypass-cooldown": "申请绕过冷却", "severity:emergency": "紧急级别"
};
const notices = { firing: "首次触发", severity_increased: "等级提升", resolved: "恢复", expired: "过期", repeat: "重复提醒" };
const metrics = {
  cpuUsagePercent: "CPU 使用率 (%)", memoryUsagePercent: "内存使用率 (%)",
  diskUsagePercent: "磁盘使用率 (%)", cpuTemperatureC: "CPU 温度 (°C)", offline: "设备离线"
};

type Options = Record<string, string>;
export type Field = {
  name: string;
  label: string;
  type: "text" | "number" | "datetime-local" | "time" | "boolean" | "list" | "select" | "multiple" | "password" | "days" | "labels";
  fallback?: string;
  options?: Options;
  required?: boolean;
  hint?: string;
};
const text = (name: string, label: string, required = false, hint?: string): Field => ({ name, label, type: "text", required, hint });
const number = (name: string, label: string, fallback?: string): Field => ({ name, label, type: "number", fallback, required: fallback !== undefined });
const secret = (name: string, label: string, required = true): Field => ({ name: "config." + name, label, required, type: "password" });
const list = (name: string, label: string): Field => ({ name, label, type: "list", hint: "多项用逗号分隔" });
const toggle = (name: string, label: string, enabled = false): Field => ({ name, label, type: "boolean", fallback: String(enabled) });
const select = (name: string, label: string, options: Options, fallback: string): Field => ({ name, label, type: "select", options, fallback });
const multiple = (name: string, label: string, options: Options, fallback = ""): Field => ({ name, label, type: "multiple", options, fallback });
const name = text("name", "名称", true);
const enabled = toggle("enabled", "启用", true);
const deviceId = text("deviceId", "设备 ID");
const endpoint = secret("url", "公网 HTTPS 地址");
const channelFields: Record<string, Field[]> = {
  webhook: [endpoint, secret("signingSecret", "签名密钥（可选，至少 16 位）", false),
    multiple("config.include", "附加字段", { deviceId: "设备 ID", labels: "标签", annotations: "注释", links: "链接" })],
  telegram: [secret("botToken", "机器人令牌"), secret("chatId", "会话 ID")],
  bark: [secret("deviceKey", "设备密钥"), secret("url", "自托管推送地址（可选）", false)],
  ntfy: [secret("url", "完整主题地址"), secret("token", "令牌（可选）", false)],
  smtp: [text("config.host", "服务器域名", true), select("config.port", "端口", { "465": "465 · TLS", "587": "587 · STARTTLS" }, "465"),
    secret("user", "用户名"), secret("password", "密码"), text("config.from", "发件地址", true), list("config.to", "收件地址")],
  wecom: [endpoint], feishu: [endpoint], dingtalk: [endpoint]
};

export function fieldsFor(op: Operation, kind: string, replace: boolean, quiet: boolean, channels: Options): Field[] {
  switch (op.fields) {
    case "settings": return [toggle("ingestEnabled", "允许接入"), toggle("notificationsEnabled", "允许外发通知")];
    case "sources": return [
      text("slug", "来源标识", true, "以小写字母开头，支持数字、下划线和短横线"), text("displayName", "显示名称", true), text("description", "说明"),
      enabled, toggle("defaultNotify", "默认请求通知"), select("maxSeverity", "最高等级", levels, "critical"),
      list("allowedServices", "允许的服务"), list("allowedEnvironments", "允许的环境"), list("allowedDevices", "允许的设备"),
      list("allowedRouteTags", "允许的路由标签"), number("limits.eventsPerMinute", "每分钟事件上限", "600"), number("limits.maxActiveIncidents", "活跃事故上限", "5000")
    ];
    case "keys": return [
      name, multiple("scopes", "授予权限", scopes, "alerts:write"), { name: "expiresAt", label: "到期时间", type: "datetime-local" },
      list("restrictions.services", "限定服务"), list("restrictions.environments", "限定环境"),
      list("restrictions.devices", "限定设备"), list("restrictions.routeTags", "限定路由标签"),
      select("restrictions.maxSeverity", "最高等级", { "": "随来源", ...levels }, "")
    ];
    case "channels": return [
      name, enabled, select("kind", "渠道类型", providers, "webhook"),
      ...(!op.initial || replace ? channelFields[kind] ?? [] : [])
    ];
    case "routes": return [
      name, enabled, text("routeTag", "路由标签"), number("priority", "优先级", "0"),
      list("match.sources", "匹配来源标识"), list("match.services", "匹配服务"), list("match.environments", "匹配环境"),
      { name: "match.labels", label: "匹配标签", type: "labels", hint: "JSON 字符串映射，留空不限" },
      select("match.minSeverity", "最低等级", { "": "不限", ...levels }, ""),
      multiple("channels", "投递渠道（至少一项）", channels),
      multiple("notifyOn", "通知事件", notices, "firing,severity_increased,resolved"),
      number("cooldownSeconds", "冷却时间（秒）", "900"), number("repeatIntervalSeconds", "重复间隔（秒，留空不重复）"),
      number("maxRepeats", "重复上限", "3"), toggle("allowCooldownBypass", "允许申请绕过冷却"), toggle("continueMatching", "继续匹配后续路由"),
      toggle("quietHours.enabled", "启用免打扰"),
      ...(quiet ? [
        { ...text("quietHours.timezone", "时区", true), fallback: "Asia/Shanghai" },
        { name: "quietHours.days", type: "days" as const, label: "星期（周一至周日为 1 至 7）", fallback: "1,2,3,4,5,6,7", required: true },
        { name: "quietHours.start", label: "开始", type: "time" as const, fallback: "23:00", required: true },
        { name: "quietHours.end", label: "结束", type: "time" as const, fallback: "08:00", required: true },
        select("quietHours.mode", "处理方式", { defer: "延迟发送", suppress: "不发送" }, "defer"),
        select("quietHours.bypassMinSeverity", "允许打扰的最低等级", { "": "禁止打扰", ...levels }, "")
      ] : [])
    ];
    case "preview": return [text("incidentId", "事故 ID", true), select("event", "模拟事件", notices, "firing")];
    case "rules": return [
      name, enabled, deviceId, select("metric", "监测指标", metrics, "cpuUsagePercent"),
      number("threshold", "触发阈值", "90"), number("recoveryThreshold", "恢复阈值"),
      select("severity", "等级", levels, "warning"), toggle("notify", "请求通知"), list("routeTags", "路由标签")
    ];
    case "silences": return [
      text("incidentId", "事故 ID"), text("sourceId", "来源 ID"), deviceId, text("service", "服务"), text("environment", "环境"),
      { name: "startsAt", type: "datetime-local", label: "开始时间（留空立即生效）" },
      { name: "endsAt", type: "datetime-local", label: "结束时间", required: true }, text("reason", "维护原因", true)
    ];
    default: return [];
  }
}

export function initialValue(resource: Resource | undefined, field: Field): string {
  const [key, nested] = field.name.split(".");
  const parent = resource?.[key];
  const value = nested ? (parent as Record<string, unknown> | undefined)?.[nested] : parent;
  if (value === undefined || value === null) return field.fallback ?? "";
  if (field.type === "labels") return JSON.stringify(value);
  return String(value);
}

/** Build only the fields accepted by the selected operation. Never echo a read DTO. */
export function payload(fields: Field[], form: FormData) {
  const result: Record<string, unknown> = {};
  for (const field of fields) {
    const { name, type } = field;
    const input = String(form.get(name) ?? "");
    const raw = type === "password" ? input : input.trim();
    if (!raw && type !== "multiple" && type !== "boolean") {
      if (field.required) throw new Error("required");
      continue;
    }
    let value: unknown = raw;
    if (type === "multiple") value = form.getAll(name);
    if (type === "number" || name === "config.port") value = Number(raw);
    if (type === "datetime-local") value = new Date(raw).toISOString();
    if (type === "boolean") value = raw === "true";
    if (name === "quietHours.enabled" && !value) continue;
    if (type === "labels") value = JSON.parse(raw);
    if (type === "list" || type === "days") {
      const parts = raw.split(/[,，]/).map((part) => part.trim()).filter(Boolean);
      value = type === "days" ? parts.map(Number) : parts;
    }
    const [key, nested] = name.split(".");
    if (!nested) result[key] = value;
    else {
      const parent = (result[key] ??= {}) as Record<string, unknown>;
      parent[nested] = value;
    }
  }
  if (fields.some((field) => field.name === "endsAt")
      && !["incidentId", "sourceId", "deviceId", "service", "environment"].some((key) => result[key])) {
    throw new Error("silence_target_required");
  }
  return result;
}
