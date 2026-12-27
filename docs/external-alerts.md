# 观澜告警接入与运维

[设计与协议草案](plans/external-alerts-api.md)中的 D01–D18 为默认选择。本页描述已接入的 v1 行为。功能默认关闭，升级后无需为原有设备配置告警密钥。

## 启用顺序

1. 备份数据库或本地数据目录。仅在 Hub 受控环境中设置 `DSC_ALERTS_ENABLED=true`。使用可信 HTTPS 反向代理，清除客户端自带的转发头，向 Hub 传递实际的协议与主机。跨域控制台须在 `CORS_ORIGINS` 中逐个配置可信来源。
2. 外部写入需要 `DSC_ALERT_INGEST_ENABLED=true` 和独立随机 `DSC_ALERT_KEY_PEPPER`（至少 32 字符）。通知需要 `DSC_NOTIFICATIONS_ENABLED=true` 和 `DSC_NOTIFICATION_ENCRYPTION_KEY`（32 个随机字节的标准 Base64，保留末尾填充）。两者均不得复用其他口令。单独备份密钥。更换前者会使所有接入密钥失效，更换后者需重新录入渠道配置。
3. 重启 Hub 后在网页的「设置 → 告警与通知」创建来源与密钥。先只授予 `alerts:write` 和 `alerts:read`。来源策略与密钥限制取交集。明文只显示一次。平滑轮换时先另建新密钥，切换接入方后撤销旧密钥。「轮换」会立即撤销原密钥。
4. 先验证只记录模式。需要外发时添加渠道与路由并授予 `notifications:request`。使用路由标签还需 `notifications:route` 和来源允许列表。测试渠道按钮会真实发送，请仅在受控环境使用。管理界面的开关不能覆盖环境禁用。
5. 网页和桌面端从「告警」查看并处理事故。原生客户端在「关注」内查看、确认、撤销和静默一小时。旧 Hub 或关闭功能时，客户端保留原有设备功能。

## 外部 API

所有路径相对于 `/api/alerts/v1`。使用 HTTPS、`Authorization: Bearer <来源密钥>`、`Content-Type: application/json`，禁止请求压缩。以下 Node.js 示例从进程环境读取凭据，不记录接入密钥或完整响应。重试同一事件时请保留相同的事件 ID 和内容。

```js
const base = new URL("/api/alerts/v1/", process.env.GUANLAN_URL);
if (base.protocol !== "https:") throw new Error("HTTPS required");
async function submit(data) {
  const response = await fetch(new URL("events", base), {
    method: "POST", redirect: "error",
    headers: { Authorization: "Bearer " + process.env.GUANLAN_INGEST_KEY, "Content-Type": "application/json" },
    body: JSON.stringify(data)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}
const { incidentId } = await submit({
  eventId: "backup-run-42-failed", action: "fire", service: "backup",
  key: "daily", severity: "error", title: "备份失败", notify: false,
  heartbeatTtlSeconds: 300
});
await submit({ eventId: "backup-run-42-ping", action: "heartbeat", incidentId });
await submit({ eventId: "backup-run-42-ok", action: "resolve", incidentId, resolution: "校验通过" });
```

| 方法与路径 | 约束 |
|---|---|
| GET /capabilities | 查看功能、权限和限制 |
| POST /events | fire 首建返回 201，合并、update、heartbeat、resolve 返回 200。单项可用 Idempotency-Key 代替 eventId |
| POST /events/batch | events 数组，每项必须有 eventId。最多 100 项、512 KiB，单项最多 32 KiB。HTTP 200 时仍须检查每项 ok 与 statusCode |
| GET /events/{eventId} | 查看 7 天内的回执 |
| GET /incidents | 可按状态、来源范围内的服务、设备、级别、标签、时间等过滤。将 nextCursor 连同原筛选参数传回 |
| GET /incidents/{id} | 详情。追加 /events 查看时间线，追加 /notifications 查看脱敏投递状态（需 notifications:read） |
| POST /incidents/{id}/ack 或 /unack | 需 alerts:ack。可带 expectedRevision，确认时可加 durationSeconds 和 comment |
| POST /incidents/{id}/silences | 需 alerts:silence。传 durationSeconds 和 reason，最长 24 小时。DELETE /silences/{id} 撤销来源静默 |

字段、样例、JSON Schema 和错误码见设计第 7–12 节。默认来源 600 事件/分钟、密钥 300 事件/分钟、查询 120 次/分钟。批次按项计费。429 按 Retry-After 退避，503 保留事件 ID 重试，409 先核对回执或最新 revision。相同来源与指纹只有一个活跃事故，终止后重开会更换 incidentId。启用 sequence 后必须持续递增。设备 ID 区分大小写，关联设备需存在。没有上报的租期事故进入 expired。

## 通知与设备规则

- 默认只记录。notify 为 false 时禁止新增投递并取消未发送的任务，已在网络中发送的请求无法撤回。省略通知意愿时，首次使用来源默认值，后续继承。没有通知权限的写入不会开启通知。heartbeat 不接受通知参数。
- notifyOn 默认包含 firing、severity_increased 和 resolved。重复提醒须在事件和路由两处开启，并设置 repeatIntervalSeconds。普通冷却 900 秒，升级间隔默认 300 秒。恢复只发往先前投递过故障的渠道。静默、确认、路由、免打扰和渠道版本在发送前重新检查。免打扰按指定时区及星期判断，延迟任务每分钟复核。
- Webhook 仅支持公网 HTTPS 默认端口，逐次解析、检查全部地址、绑定连接并禁用重定向。可配置 signingSecret，验签输入为 X-Guanlan-Timestamp、英文句点、原始请求体，X-Guanlan-Signature 为 v1= 加 HMAC-SHA256 十六进制。以 X-Guanlan-Delivery-Id 去重。默认省略设备 ID、标签、注释、链接，标题和描述会发送到所选渠道，切勿包含敏感信息。
- Telegram 使用机器人和会话，Bark 使用设备密钥，ntfy 使用主题 HTTPS 地址。SMTP 仅支持 465 TLS、587 STARTTLS。企业微信、飞书、钉钉支持文本机器人。所有渠道配置以 AES-256-GCM 加密保存，列表不返回配置。变更渠道会使旧版本排队任务失效。
- 设备规则按设备 ID 或全体设备匹配。支持 CPU 使用率、内存、磁盘、CPU 温度和离线。数值达到阈值触发，降至恢复阈值且低于触发值后恢复。不可用读数不参与判断。离线规则跟随 Hub 状态，不使用数值阈值。规则使用独立内部来源 guanlan-device，不能创建外部密钥。每两秒合并处理设备最新状态，每五分钟全量核对，短暂尖峰可能被合并。

## 管理与故障排查

管理路径为 `/api/admin/alerts/v1`，使用控制台签名会话。从 GET /capabilities 获取 csrfToken 并在写请求携带 X-CSRF-Token。密钥、渠道、路由、规则、重投、开关和来源管理还需通过 X-Alert-Reauth 重新校验控制台凭据。请勿记录这些请求头。管理端点见设计第 15 节，另有 GET/POST /rules 和 PUT /rules/{id}。

- GET /health 返回队列、最早积压时长、死信、接入、重放、拒绝、后台任务、Redis 降级和最近扫描状态。启用通知时，最近成功轮询距今超过 30 秒且超过三倍轮询周期加两倍发送超时，标记为停滞。死信、停滞或 Redis 降级均在运行状态页显示警告。
- GET /metrics 使用管理会话，返回设计第 19.1 节的 JSON 指标。接入耗时从逐项校验到事务结束，投递耗时按单次渠道调用统计，均返回 count、sum 和 max（毫秒）。投递次数含失败与重试，最近成功轮询为 Unix 秒。进程计数重启清零，当前队列与活跃数从存储获取。指标不包含来源名、事故 ID、地址或业务标签。
-GET /audit 返回最近 200 次管理操作。投递页可查看尝试记录并重投死信。默认最多尝试 6 次，延迟约 30 秒、2 分钟、10 分钟、30 分钟和 2 小时。至少一次投递，超时后接收方可能已经处理。
- MySQL 8.0+ 启动时执行 `apps/server/src/alerts/store.ts` 的 13 张表幂等建表。每条记录一个 JSON 文档，热字段使用区分大小写的生成列与索引。策略行锁串行化事务，慢渠道请求在提交后执行。规则与开关保存在 notification_state。Redis 限流不可用时降级到进程内保守配额。未配置 MySQL 时沿用 Hub 本地模式限制，单进程原子保存 data/alerts.json。存储初始化或必要配置失败时关闭告警并记录错误，禁止自动切换数据源。
- 每小时分批清理。已结束事故 180 天、普通事件 90 天、心跳和回执 7 天、已结束投递及尝试 30 天、死信 90 天、审计 180 天。活跃事故和待发任务受保护。回滚时先停外部接入及通知，再关闭 DSC_ALERTS_ENABLED 并重启。保留表、快照和密钥，恢复前检查待发任务。
- 仅在隔离环境运行 `pnpm --filter @dsc/server test:alerts` 和 `test:notifications`。真实 MySQL、Redis 测试使用 PR 的 Server query regression 工作流。未提供原生后台推送、Web Push、Alertmanager/Grafana 协议、角色系统和分组升级策略。
