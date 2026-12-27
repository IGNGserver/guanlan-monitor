# 观澜（Guanlan）外部告警接入与可选通知管道设计方案

| 项目 | 内容 |
|---|---|
| 文档状态 | 设计基线 · D01–D18 采用推荐项 |
| 设计日期 | 2026-12-27 |
| 目标仓库 | `IGNGserver/guanlan-monitor` |
| 基线版本 | `3.0.194` |
| 基线提交 | `d278a2f09aec21b35eb770e7aa4c8af5d5d99801` |
| 设计范围 | Hub、共享契约、Web、Desktop、iOS、Android |
| 当前阶段 | 实现说明与差异见[接入与运维](../external-alerts.md) |
| 建议 API 版本 | `v1` |

## 1. 执行摘要

### 1.1 目标

为观澜增加统一的外部告警接入能力，让任意受信任的程序、服务、自动化脚本和监控系统能够：

- 主动向观澜报告某个服务发生异常。
- 持续更新异常状态、严重程度和诊断信息。
- 在服务恢复后主动解除告警。
- 根据需要选择是否通知用户。
- 查询告警状态、历史记录和通知结果。
- 将告警关联到已有设备。
- 通过统一控制台完成确认、静默、维护和通知配置。

典型使用场景包括：

| 接入方 | 告警场景 | 通知策略示例 |
|---|---|---|
| 网站后端 | 数据库连接失败 | 立即通知，恢复时再次通知 |
| 定时备份程序 | 当日备份失败 | 记录并通知，重复失败合并 |
| Docker 服务 | 容器持续重启 | 连续异常后通知 |
| 自动化脚本 | 非关键任务执行失败 | 只记录 |
| 文件同步服务 | 同步队列积压 | 超过阈值后通知 |
| 外部监控平台 | 上游检测到服务不可用 | 导入告警，避免重复发送 |
| 设备客户端 | 磁盘、温度等异常 | 关联设备并按严重程度路由 |
| CI/CD | 部署失败 | 通知指定渠道，恢复后关闭 |

### 1.2 推荐方案

建议建立六个相互独立、通过明确契约连接的模块：

1. **告警来源管理**，负责来源身份、独立密钥、权限和配额。
2. **告警接入 API**，负责单条及批量接入、校验、幂等和限流。
3. **告警生命周期引擎**，负责去重、状态转换、历史和过期处理。
4. **通知策略引擎**，负责调用方意愿、路由、静默、免打扰和节流。
5. **持久化通知队列**，负责异步投递、失败重试和结果记录。
6. **告警中心**，提供跨平台的查询、管理和状态展示。

**第一阶段建议交付完整的告警生命周期、独立密钥、告警中心和通用 Webhook 通知。** 后续逐步增加 Telegram、Bark、ntfy、SMTP 和原生移动推送。

### 1.3 核心设计原则

- 告警接入和通知投递分别拥有独立的成功状态。
- `notify: false` 必须得到严格执行。
- 调用方能够请求通知，管理员拥有最终策略控制权。
- 未配置通知渠道时，告警系统仍然完整可用。
- MySQL 保存权威状态，Redis 属于可降级的辅助设施。
- 一个来源不能访问或控制其他来源的告警。
- 告警可以独立于设备存在。
- 历史告警不可因设备删除、来源停用或通知失败而消失。
- 新能力默认关闭，对既有设备采集、历史数据和客户端保持兼容。

---

## 2. 当前架构与差距

### 2.1 已核实的基线

以下内容基于 `d278a2f0` 的仓库源码。

| 模块 | 当前实现 | 可复用部分 |
|---|---|---|
| Hub HTTP 服务 | Fastify 5 | 路由、生命周期、请求校验 |
| 数据验证 | Zod 4 | 请求及配置 Schema |
| 控制台认证 | 签名 `dsc_session` Cookie | 控制台告警管理接口 |
| Agent 认证 | `ACCESS_KEY`、Bearer | 认证工具函数 |
| Agent 实时连接 | 独立注册的设备凭据 | 凭据摘要及撤销设计经验 |
| 持久化 | MySQL 8+ | UTC 时间、连接池、事务 |
| 实时存储 | Redis | 分布式限流、短期缓存 |
| 本地存储 | Local JSON Store | 串行写入和原子快照模式 |
| 控制台实时更新 | Socket.IO `device:update` | 告警变更推送 |
| 设备实时采集 | 原生 WebSocket | 保持独立 |
| 跨端契约 | `@dsc/shared` | DTO 和客户端接口 |
| 控制台 | `@dsc/console-ui` | M3E、工作区、导航、适配器 |
| Web | Next.js PWA | 登录、API、Socket.IO |
| Desktop | Electron | 主进程 HubClient、IPC |
| iOS | Swift 原生 | HubClient、Attention、设置 |
| Android | Kotlin 原生 | Retrofit、ViewModel、Attention |

### 2.2 关键源码核查

#### 服务端

- `apps/server/src/index.ts`
  - 初始化 Fastify、Cookie、CORS、压缩、MySQL 和 Redis。
  - 注册设备、Agent 和实时路由。
  - 通过 Socket.IO 广播 `device:update`。
  - 管理定时任务、优雅关闭及数据库写锁。

- `apps/server/src/routes.ts`
  - 定义登录、Session、设备、历史和管理接口。
  - `requireAuth` 校验并续期控制台 Session。

- `apps/server/src/auth.ts`
  - 提供 `safeEqual`、`getBearerToken` 和认证失败限流。
  - Session 与 `ACCESS_KEY` 的凭据版本绑定。

- `apps/server/src/config.ts`
  - 已有 `DSC_DB_MODE`、`DSC_INSTANCE_ID`、MySQL/Redis 配置。
  - 外部存储模式要求同时配置 MySQL 和 Redis。
  - 生产环境使用本地回退需要显式允许。

- `apps/server/src/lifecycle.ts`
  - 已有 `nonOverlappingTask`、定时任务等待及过期调度工具。

#### 存储

- `storage/mysql.ts` 使用 UTC 会话，要求 MySQL 8.0 及以上。
- `storage/store-metadata.ts` 提供实例归属校验和写锁。
- `storage/mysql-write-batcher.ts` 面向分钟、小时指标批量写入。
- `storage/redis-read-cache.ts` 提供带命名空间和 TTL 的读取缓存。
- `repositories/devices.ts` 已实现事务、设备 ID 大小写敏感和软删除。
- `repositories/history-schema.ts` 提供历史指标表结构定义。
- `repositories/local.ts` 使用串行队列、临时文件和提交后快照。

#### 实时通信

当前存在两条不同的实时链路：

| 链路 | 使用者 | 用途 |
|---|---|---|
| `/socket.io` | 控制台 | Session 认证后的设备更新 |
| `/api/agent/realtime` | Agent | 指标、进程、Docker 按需实时采集 |

告警变更应接入第一条链路。

#### 客户端

当前共享工作区路由包含：

- `overview`
- `devices`
- `device`
- `settings`

Web 已支持 Socket.IO，Desktop 使用宿主驱动的可见性轮询。两者通过共享控制台适配器连接 UI。

iOS 已有本地每日提醒，Android 已有本地 Attention 判断。这些功能可以继续保留，新增的 Hub 告警作为独立数据来源接入。

### 2.3 当前缺失的能力

在本次检查的服务端、共享类型及相关存储定义中，未发现以下实现：

- 独立的外部告警来源。
- 按来源授权的 Ingest API Key。
- 持久化告警实例和告警事件表。
- 告警去重与生命周期引擎。
- 服务端告警静默和维护窗口。
- 通知渠道、路由和投递队列。
- 告警通知重试、死信及投递日志。
- 跨端统一的告警中心。

另需修正初始假设中的一个细节。观澜已有 `live/credentials.ts` 管理经过摘要处理的设备实时连接凭据，但该凭据只适用于 Agent 身份，不能直接作为外部服务的告警密钥。

---

## 3. 总体架构

```mermaid
flowchart TD
    A[外部程序 / 服务 / 脚本]
    B[外部告警 REST API v1]
    C[来源认证 / 权限 / 配额]
    D[校验 / 幂等 / 指纹]
    E[告警生命周期引擎]
    F[(MySQL / Local Store)]
    G[(Redis)]
    H[通知策略引擎]
    I[持久化 Outbox]
    J[Notification Worker]
    K[Webhook]
    L[Telegram / Bark / ntfy / SMTP]
    M[Socket.IO 告警变更]
    N[Web / Desktop / iOS / Android]
    O[控制台管理 API]

    A --> B --> C --> D --> E
    C -.-> G
    E --> F
    E --> H
    H --> I
    I --> F
    I --> J
    J --> K
    J --> L
    J --> F
    E --> M --> N
    N --> O --> E
    O --> H
```

### 3.1 写入一致性

一次成功的告警接入，在同一个数据库事务中完成：

1. 校验来源、密钥有效性及权限。
2. 检查幂等记录。
3. 定位并锁定告警身份。
4. 创建或更新告警实例。
5. 追加不可变事件记录。
6. 计算通知决策。
7. 按需创建持久化投递任务。
8. 保存幂等回执。
9. 提交事务。

事务提交后：

- 返回 HTTP 成功响应。
- 向已认证的控制台发送变更提示。
- 唤醒通知 Worker。

任何第三方 HTTP 请求均在事务之外执行。

### 3.2 接收与投递状态

需要明确区分以下状态：

| 状态 | 含义 |
|---|---|
| `accepted` | 告警已被持久化 |
| `suppressed` | 通知被调用方或策略抑制 |
| `queued` | 通知任务已进入持久化队列 |
| `deferred` | 通知等待免打扰或节流窗口结束 |
| `delivered` | 通知渠道已返回成功 |
| `failed` | 当前投递尝试失败 |
| `dead` | 重试耗尽，需要处理 |

`delivered` 只代表渠道接受了通知，无法统一保证最终用户已经阅读。

---

## 4. 告警领域模型

### 4.1 核心对象

| 对象 | 含义 |
|---|---|
| Source | 接入观澜的独立外部程序或服务 |
| Ingest Key | 某个 Source 的受限访问凭据 |
| Fingerprint | 同一类故障的稳定身份 |
| Alert Identity | 持有指纹及最近一次事故信息的身份记录 |
| Incident | 从一次触发到恢复的完整事故 |
| Alert Event | 事故中的一条不可变操作记录 |
| Acknowledgement | 用户已知晓并接手处理 |
| Silence | 在指定时间内抑制匹配通知 |
| Notification Channel | 实际的通知渠道 |
| Notification Route | 匹配告警并选择渠道的规则 |
| Delivery | 一次独立的渠道投递任务 |
| Delivery Attempt | 某个投递任务的一次实际发送尝试 |

### 4.2 严重程度

建议采用五级：

| API 值 | 中文 | 默认处理建议 |
|---|---|---|
| `info` | 信息 | 仅记录 |
| `warning` | 警告 | 展示，允许配置通知 |
| `error` | 错误 | 请求通知时正常发送 |
| `critical` | 严重 | 高优先级通知 |
| `emergency` | 紧急 | 最高优先级，允许专属升级策略 |

严重程度是告警属性，与通知权限独立。

普通来源可以限制最高严重程度为 `error` 或 `critical`。`emergency` 需要明确授权。

### 4.3 生命周期

建议将生命周期、确认和静默分开建模。

```mermaid
stateDiagram-v2
    [*] --> Firing: fire
    Firing --> Firing: fire / update / heartbeat
    Firing --> Resolved: resolve
    Firing --> Expired: TTL 到期
    Resolved --> Firing: 新事故 fire
    Expired --> Firing: 新事故 fire
```

生命周期：

```text
firing
resolved
expired
```

正交状态：

```text
acknowledged: boolean
silenced: boolean
```

一个告警可以同时处于：

```json
{
  "status": "firing",
  "acknowledged": true,
  "silenced": true
}
```

确认不会自动恢复告警，静默也不会阻止告警记录更新。

### 4.4 操作语义

| 操作 | 无活跃事故 | 存在活跃事故 | 已终止事故 |
|---|---|---|---|
| `fire` | 创建 | 合并并更新 | 创建下一次事故 |
| `update` | 404 | 更新可变字段 | 409 |
| `heartbeat` | 404 | 刷新活跃时间及 TTL | 409 |
| `resolve` | 404 | 标记恢复 | 相同目标返回幂等结果 |
| `ack` | 404 | 标记已确认 | 409 |
| `unack` | 404 | 清除确认 | 409 |
| `silence` | 可建立预防性规则 | 抑制通知 | 规则继续依时间生效 |

建议：

- 重复 `fire` 不创建重复活跃事故。
- `update` 允许调整严重程度和描述。
- `heartbeat` 不改变严重程度、标题或路由。
- `resolve` 保留全部历史。
- 已恢复后再次触发，生成新的 `incidentId`。
- 所有涉及特定事故的操作优先使用 `incidentId`，避免历史消息关闭新事故。

### 4.5 确认机制

确认信息包含：

```json
{
  "acknowledged": true,
  "acknowledgedAt": "2026-12-27T02:10:00.000Z",
  "acknowledgedUntil": "2026-12-27T04:10:00.000Z",
  "comment": "已开始排查"
}
```

默认行为：

- 已确认事故停止重复提醒。
- 首次确认不改变事故严重程度。
- 确认可以永久有效至事故恢复，也可以设置到期时间。
- 是否在严重程度升级后清除确认由管理员配置，建议默认清除并允许重新通知。

---

## 5. 数据模型与存储设计

### 5.1 存储职责

| 数据 | MySQL | Redis | Local |
|---|---|---|---|
| 来源及密钥摘要 | 权威 | 不缓存密钥明文 | 持久化 |
| 告警身份及实例 | 权威 | 可选短缓存 | 持久化 |
| 告警事件 | 权威 | 无 | 持久化 |
| 幂等回执 | 权威 | 可选加速 | 持久化 |
| 限流 | 配额配置 | Token Bucket | 内存限流 |
| 静默及路由 | 权威 | 可选缓存 | 持久化 |
| 通知 Outbox | 权威 | 可选唤醒 | 持久化 |
| 投递历史 | 权威 | 无 | 持久化 |
| 冷却及重复提醒 | 权威 | 可选加速 | 持久化 |

### 5.2 MySQL 公共约定

- MySQL 8.0+，InnoDB。
- 时间统一使用 UTC `DATETIME(3)`。
- ID 使用应用生成的 UUID，建议数据库使用 `BINARY(16)`。
- 外部可读的 UUID 采用标准字符串格式。
- SHA-256 摘要使用 `BINARY(32)`。
- 外部标识采用大小写敏感比较。
- JSON 用于受 Schema 限制的扩展结构。
- 常用过滤字段使用独立列和索引。
- 不使用 SQL 原生 ENUM 固化后续可能扩展的业务状态。
- 每个数据库保持当前 Hub 实例归属约束。

### 5.3 建议数据表

#### `alert_sources`

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | BINARY(16) PK | 来源 ID |
| `slug` | VARCHAR(64) UNIQUE | 稳定来源名称 |
| `display_name` | VARCHAR(128) | 显示名称 |
| `description` | VARCHAR(1024) | 说明 |
| `enabled` | BOOLEAN | 是否允许接入 |
| `default_notify` | BOOLEAN | 默认通知意愿 |
| `max_severity` | VARCHAR(16) | 严重程度上限 |
| `policy_json` | JSON | 来源许可范围与配额 |
| `created_at` | DATETIME(3) | 创建时间 |
| `updated_at` | DATETIME(3) | 更新时间 |
| `disabled_at` | DATETIME(3) NULL | 停用时间 |

`slug` 建议创建后保持稳定，调用方无需主动提交来源 ID。

#### `alert_ingest_keys`

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | BINARY(16) PK | 密钥记录 ID |
| `source_id` | BINARY(16) | 来源 |
| `key_id` | VARCHAR(32) UNIQUE | 非秘密查询标识 |
| `secret_digest` | BINARY(32) | 密钥验证摘要 |
| `digest_version` | SMALLINT | 摘要方案版本 |
| `name` | VARCHAR(128) | 用途名称 |
| `scopes_json` | JSON | 权限集合 |
| `restrictions_json` | JSON | 服务、环境、设备及路由限制 |
| `expires_at` | DATETIME(3) NULL | 到期时间 |
| `revoked_at` | DATETIME(3) NULL | 撤销时间 |
| `last_used_at` | DATETIME(3) NULL | 最近使用 |
| `created_at` | DATETIME(3) | 创建时间 |

索引：

```sql
UNIQUE KEY uq_alert_key_id (key_id)
KEY ix_alert_keys_source (source_id, revoked_at)
```

允许一个来源拥有多把密钥，支持无中断轮换。

#### `alert_identities`

该表用于保证同一指纹最多存在一个活跃事故。

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | BINARY(16) PK | 身份 ID |
| `source_id` | BINARY(16) | 来源 |
| `fingerprint_hash` | BINARY(32) | 规范化指纹摘要 |
| `fingerprint_version` | SMALLINT | 算法版本 |
| `active_incident_id` | BINARY(16) NULL | 当前活跃事故 |
| `last_incident_id` | BINARY(16) NULL | 最近事故 |
| `generation` | BIGINT UNSIGNED | 事故代次 |
| `last_sequence` | BIGINT UNSIGNED NULL | 可选事件序号水位 |
| `last_occurred_at` | DATETIME(3) NULL | 最近业务事件时间 |
| `updated_at` | DATETIME(3) | 更新时间 |

核心约束：

```sql
UNIQUE KEY uq_alert_identity (source_id, fingerprint_hash)
```

创建身份时使用原子插入加事务行锁，不能仅依赖应用层的先查询再插入。

#### `alert_incidents`

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | BINARY(16) PK | 事故 ID |
| `identity_id` | BINARY(16) | 告警身份 |
| `source_id` | BINARY(16) | 来源 |
| `generation` | BIGINT UNSIGNED | 事故代次 |
| `status` | VARCHAR(16) | 生命周期 |
| `severity` | VARCHAR(16) | 当前严重程度 |
| `service` | VARCHAR(128) | 服务 |
| `environment` | VARCHAR(64) | 环境 |
| `device_id` | VARCHAR(128) NULL | 当前设备关联 |
| `original_device_id` | VARCHAR(128) NULL | 原始关联快照 |
| `alert_key` | VARCHAR(128) NULL | 调用方故障类型 |
| `title` | VARCHAR(256) | 标题 |
| `description` | TEXT | 说明 |
| `labels_json` | JSON | 标签 |
| `annotations_json` | JSON | 扩展信息 |
| `links_json` | JSON | 相关链接 |
| `notification_intent_json` | JSON | 当前通知意愿 |
| `first_fired_at` | DATETIME(3) | 首次触发 |
| `last_seen_at` | DATETIME(3) | 最近有效报告 |
| `last_changed_at` | DATETIME(3) | 最近实质变化 |
| `expires_at` | DATETIME(3) NULL | 过期时间 |
| `heartbeat_ttl_seconds` | INT UNSIGNED NULL | 心跳租期 |
| `resolved_at` | DATETIME(3) NULL | 恢复时间 |
| `resolution_reason` | VARCHAR(64) NULL | 结束原因 |
| `acknowledged_at` | DATETIME(3) NULL | 确认时间 |
| `acknowledged_until` | DATETIME(3) NULL | 确认到期 |
| `ack_comment` | VARCHAR(1024) NULL | 确认备注 |
| `occurrence_count` | BIGINT UNSIGNED | 触发计数 |
| `revision` | BIGINT UNSIGNED | 当前版本 |
| `created_at` | DATETIME(3) | 创建时间 |
| `updated_at` | DATETIME(3) | 更新时间 |

建议索引：

```sql
UNIQUE KEY uq_incident_generation (identity_id, generation)
KEY ix_incident_status (status, last_changed_at, id)
KEY ix_incident_source (source_id, status, last_changed_at, id)
KEY ix_incident_service (service, environment, status)
KEY ix_incident_device (device_id, status, last_changed_at)
KEY ix_incident_expiry (status, expires_at)
KEY ix_incident_resolved (resolved_at)
```

对于标签过滤，第一阶段通过来源、状态、时间等索引先缩小扫描范围，再处理 JSON 条件。规模增大后引入专门的 `alert_incident_labels` 索引表。

#### `alert_events`

不可变事件历史。

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | BINARY(16) PK | 内部事件 ID |
| `incident_id` | BINARY(16) | 事故 |
| `source_id` | BINARY(16) | 来源 |
| `external_event_id` | VARCHAR(128) NULL | 外部事件标识 |
| `event_type` | VARCHAR(32) | 事件类型 |
| `actor_type` | VARCHAR(24) | source、console、system |
| `actor_ref` | BINARY(16) NULL | 内部引用 |
| `revision` | BIGINT UNSIGNED | 事故版本 |
| `occurred_at` | DATETIME(3) | 业务事件时间 |
| `received_at` | DATETIME(3) | Hub 接收时间 |
| `changes_json` | JSON | 变更内容 |
| `notification_decision_json` | JSON | 通知决策及原因 |

事件类型建议：

```text
fired
repeated
updated
heartbeat
severity_changed
acknowledged
unacknowledged
ack_expired
silenced
unsilenced
resolved
expired
```

索引：

```sql
UNIQUE KEY uq_incident_revision (incident_id, revision)
KEY ix_alert_event_timeline (incident_id, received_at, id)
KEY ix_alert_event_retention (received_at)
```

外部事件去重交由 `alert_idempotency` 管理，避免与长期事件保留策略耦合。

#### `alert_idempotency`

| 字段 | 类型 | 说明 |
|---|---|---|
| `source_id` | BINARY(16) | 来源 |
| `operation` | VARCHAR(32) | 操作域 |
| `key_hash` | BINARY(32) | 幂等键摘要 |
| `request_hash` | BINARY(32) | 规范化请求摘要 |
| `incident_id` | BINARY(16) NULL | 目标事故 |
| `event_id` | BINARY(16) NULL | 内部事件 |
| `http_status` | SMALLINT | 原始结果 |
| `response_json` | JSON | 原始安全回执 |
| `expires_at` | DATETIME(3) | 幂等有效期 |

```sql
PRIMARY KEY (source_id, operation, key_hash)
KEY ix_alert_idempotency_expiry (expires_at)
```

#### `alert_silences`

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | BINARY(16) PK | 静默 ID |
| `source_id` | BINARY(16) NULL | 来源限制 |
| `incident_id` | BINARY(16) NULL | 单次事故限制 |
| `matchers_json` | JSON | 服务、环境、标签等 |
| `starts_at` | DATETIME(3) | 开始 |
| `ends_at` | DATETIME(3) | 结束 |
| `reason` | VARCHAR(1024) | 原因 |
| `created_by_type` | VARCHAR(24) | 创建者类型 |
| `created_by_ref` | BINARY(16) NULL | 创建者引用 |
| `cancelled_at` | DATETIME(3) NULL | 取消时间 |
| `created_at` | DATETIME(3) | 创建时间 |

第一阶段支持一次性静默和维护窗口。周期性日历规则放入后续阶段。

#### `notification_channels`

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | BINARY(16) PK | 渠道 ID |
| `name` | VARCHAR(128) | 名称 |
| `provider` | VARCHAR(32) | 渠道类型 |
| `enabled` | BOOLEAN | 启用状态 |
| `config_json` | JSON | 非秘密配置 |
| `secret_ciphertext` | BLOB NULL | 加密后的敏感配置 |
| `key_version` | SMALLINT NULL | 加密版本 |
| `revision` | BIGINT UNSIGNED | 配置版本 |
| `last_success_at` | DATETIME(3) NULL | 最近成功 |
| `last_failure_at` | DATETIME(3) NULL | 最近失败 |
| `created_at` | DATETIME(3) | 创建时间 |
| `updated_at` | DATETIME(3) | 更新时间 |

#### `notification_routes`

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | BINARY(16) PK | 路由 ID |
| `name` | VARCHAR(128) | 路由名称 |
| `route_tag` | VARCHAR(64) UNIQUE | 调用方可引用的别名 |
| `enabled` | BOOLEAN | 启用状态 |
| `priority` | INT | 优先级 |
| `matchers_json` | JSON | 匹配条件 |
| `notify_on_json` | JSON | 允许的通知事件 |
| `quiet_hours_json` | JSON NULL | 免打扰配置 |
| `cooldown_seconds` | INT UNSIGNED | 冷却时间 |
| `repeat_interval_seconds` | INT UNSIGNED NULL | 重复提醒 |
| `continue_matching` | BOOLEAN | 是否继续匹配 |
| `revision` | BIGINT UNSIGNED | 配置版本 |

配套表：

```text
notification_route_channels
  route_id
  channel_id
  PRIMARY KEY (route_id, channel_id)
```

#### `notification_outbox`

每一行代表一个待处理的渠道投递。

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | BINARY(16) PK | 投递 ID |
| `incident_id` | BINARY(16) | 事故 |
| `event_id` | BINARY(16) | 原始事件 |
| `source_id` | BINARY(16) | 来源 |
| `channel_id` | BINARY(16) | 渠道 |
| `route_id` | BINARY(16) | 路由 |
| `dedup_key` | BINARY(32) UNIQUE | 投递幂等标识 |
| `notification_type` | VARCHAR(32) | firing、resolved 等 |
| `state` | VARCHAR(24) | 队列状态 |
| `payload_json` | JSON | 脱敏后的消息快照 |
| `policy_revision` | BIGINT UNSIGNED | 决策版本 |
| `available_at` | DATETIME(3) | 下次允许执行 |
| `lease_until` | DATETIME(3) NULL | 任务租约截止 |
| `lease_token` | BINARY(16) NULL | 租约所有权 |
| `attempt_count` | INT UNSIGNED | 尝试次数 |
| `last_error_code` | VARCHAR(64) NULL | 最近错误分类 |
| `created_at` | DATETIME(3) | 创建时间 |
| `finished_at` | DATETIME(3) NULL | 结束时间 |

```sql
UNIQUE KEY uq_delivery_dedup (dedup_key)
KEY ix_delivery_ready (state, available_at, id)
KEY ix_delivery_lease (state, lease_until)
KEY ix_delivery_incident (incident_id, created_at)
```

#### `notification_delivery_attempts`

保存每次实际投递的结果：

```text
id
delivery_id
attempt_no
started_at
finished_at
provider
result
http_status
error_code
duration_ms
provider_message_ref
```

不保存敏感请求头、完整响应正文或渠道 URL。

#### `notification_state`

持久化每个事故和渠道的节流状态：

```text
incident_id
channel_id
last_firing_sent_at
last_resolved_sent_at
last_sent_severity
next_repeat_at
last_delivery_id
revision
```

主键为 `(incident_id, channel_id)`。

用于避免重启或 Redis 清空后重复通知。

#### `alert_audit_log`

记录来源管理、密钥轮换、静默操作、路由修改和手动重投等行为。

仅保存必要的内部对象引用、操作结果及时间。敏感配置不得进入审计内容。

### 5.4 设备关联规则

`deviceId` 为可选字段。

建议：

- 遵循现有设备 ID 长度及大小写敏感规则。
- 拒绝已废弃的虚拟设备 ID。
- 若指定设备，默认要求设备存在且可用，并符合密钥授权范围。
- 设备关联失败返回统一错误，避免来源枚举未授权设备。
- 不自动创建虚假设备。
- 设备重命名时更新当前关联，保留历史快照。
- 设备删除时解除当前关联，告警历史保留。
- 不将设备当前在线状态作为是否允许告警的条件。

使用自动指纹且设备发生重命名时，保留既有身份记录。接入程序应使用返回的 `incidentId` 或稳定的显式指纹完成恢复，避免新旧 ID 引起误合并。

### 5.5 Redis 设计

沿用 `redisNamespaceFor(instanceId)`。

建议命名：

```text
{namespace}:alerts:v1:rate:key:{keyId}
{namespace}:alerts:v1:rate:source:{sourceId}
{namespace}:alerts:v1:rate:ip:{ipDigest}
{namespace}:alerts:v1:summary:{scope}
{namespace}:alerts:v1:revision
```

Redis 可承担：

- Token Bucket 限流。
- 短时摘要缓存。
- 告警变化通知。
- Worker 唤醒信号。

Redis 故障时：

- 权威状态继续使用 MySQL。
- 限流退化为更保守的进程内限制。
- 缓存直接绕过。
- Outbox Worker 继续扫描数据库。
- 记录降级指标。

不得因 Redis 丢失而丢失事故、幂等记录或投递任务。

### 5.6 Local Store 等价实现

新增独立的本地告警存储，建议路径：

```text
data/alerts.json
```

使用与现有 `LocalJsonStore` 相同的可靠写入思路：

- 独立串行队列。
- 写入草稿快照。
- 完整序列化并验证。
- 安全提交后发布内存状态。
- 发生错误时保留此前已提交状态。
- 密钥仅保存摘要。
- Outbox、幂等和事故在同一次原子提交中更新。
- 文件损坏时告警功能安全关闭并报告错误。

本地模式支持与 MySQL 相同的 API 语义，但限制为单进程、低吞吐场景。

建议默认限制：

- 10,000 个事故。
- 100,000 条历史事件。
- 5,000 个未完成投递任务。

达到容量后优先按保留策略清理已结束历史，禁止静默丢弃活跃事故或未完成投递。

---

## 6. 外部 API 设计

### 6.1 基础路径

建议新增独立命名空间：

```text
/api/alerts/v1
```

控制台管理路径：

```text
/api/admin/alerts/v1
```

二者具有独立认证逻辑。

### 6.2 外部 API 清单

以下路径均相对于 `/api/alerts/v1`。

| 方法 | 路径 | 权限 | 功能 |
|---|---|---|---|
| GET | `/capabilities` | 有效密钥 | 查询接入能力和限制 |
| POST | `/events` | `alerts:write` | 单条接入 |
| POST | `/events/batch` | `alerts:write` | 批量接入 |
| GET | `/events/{eventId}` | `alerts:read` | 查询处理回执 |
| GET | `/incidents` | `alerts:read` | 查询事故列表 |
| GET | `/incidents/{incidentId}` | `alerts:read` | 事故详情 |
| GET | `/incidents/{incidentId}/events` | `alerts:read` | 时间线 |
| GET | `/incidents/{incidentId}/notifications` | `notifications:read` | 脱敏通知状态 |
| POST | `/incidents/{incidentId}/ack` | `alerts:ack` | 确认 |
| POST | `/incidents/{incidentId}/unack` | `alerts:ack` | 取消确认 |
| POST | `/incidents/{incidentId}/silences` | `alerts:silence` | 临时静默 |
| DELETE | `/silences/{silenceId}` | `alerts:silence` | 取消授权范围内静默 |

### 6.3 请求头

| 请求头 | 必填 | 说明 |
|---|---|---|
| `Authorization` | 是 | Bearer 类型独立告警密钥 |
| `Content-Type` | 写入时 | `application/json` |
| `Idempotency-Key` | 条件必填 | 单条写入的幂等标识 |
| `Accept` | 否 | 建议 `application/json` |
| `X-Request-Id` | 否 | 合法的调用方追踪标识 |

认证格式：

```http
Authorization: Bearer <source-ingest-key>
Content-Type: application/json
Idempotency-Key: backup-failure-20261227-001
```

禁止通过 URL、Query、Cookie 或外部请求体传递接入密钥。

### 6.4 权限设计

| Scope | 权限 |
|---|---|
| `alerts:write` | 触发、更新、心跳、恢复 |
| `alerts:read` | 查询本来源告警 |
| `alerts:ack` | 确认本来源告警 |
| `alerts:silence` | 对本来源事故建立受限静默 |
| `notifications:request` | 请求发送通知 |
| `notifications:read` | 查询脱敏投递状态 |
| `notifications:route` | 选择授权路由标签 |
| `notifications:bypass-cooldown` | 请求绕过普通冷却 |
| `severity:emergency` | 提交紧急级告警 |

最小权限密钥：

```json
{
  "scopes": [
    "alerts:write"
  ]
}
```

允许通知的普通来源：

```json
{
  "scopes": [
    "alerts:write",
    "alerts:read",
    "notifications:request",
    "notifications:read"
  ],
  "restrictions": {
    "services": ["backup"],
    "environments": ["production"],
    "maxSeverity": "critical",
    "routeTags": ["operations"]
  }
}
```

授权结果取来源策略、密钥权限和系统策略的交集。

---

## 7. 告警接入契约

### 7.1 最简触发请求

```http
POST /api/alerts/v1/events
```

```json
{
  "eventId": "backup-20261227-failed",
  "action": "fire",
  "service": "backup",
  "key": "daily-backup-failed",
  "severity": "error",
  "title": "每日备份失败",
  "notify": true
}
```

该请求将创建或更新对应告警，并请求按服务器策略通知用户。

### 7.2 完整触发请求

```json
{
  "eventId": "backup-20261227-failed-001",
  "action": "fire",
  "fingerprint": "backup-production-daily",
  "service": "backup",
  "environment": "production",
  "deviceId": "backup-node",
  "key": "daily-backup-failed",
  "severity": "critical",
  "title": "生产环境每日备份失败",
  "description": "备份任务已连续失败三次，请检查目标存储空间。",
  "labels": {
    "region": "east",
    "component": "scheduler",
    "job": "daily"
  },
  "annotations": {
    "summary": "备份未按计划完成",
    "failureCount": "3",
    "expectedInterval": "24h"
  },
  "links": [
    {
      "type": "runbook",
      "title": "备份故障处理手册",
      "url": "https://docs.example.com/runbooks/backup"
    },
    {
      "type": "dashboard",
      "title": "任务状态",
      "url": "https://monitor.example.com/jobs/backup"
    }
  ],
  "occurredAt": "2026-12-27T02:00:00.000Z",
  "sequence": 101,
  "heartbeatTtlSeconds": 900,
  "notify": true,
  "notifyOn": [
    "firing",
    "severity_increased",
    "resolved"
  ],
  "routeTags": [
    "operations"
  ],
  "bypassCooldown": false
}
```

上述设备名、域名及业务标识均为虚构示例。

### 7.3 请求字段约束

| 字段 | 类型 | 必填条件 | 约束及语义 |
|---|---|---|---|
| `eventId` | string | 批量必填 | 1–128，来源内唯一 |
| `action` | string | 是 | `fire` / `update` / `heartbeat` / `resolve` |
| `incidentId` | UUID | 条件 | 精确指定事故 |
| `fingerprint` | string | 否 | 1–256，稳定指纹 |
| `service` | string | fire | 1–128 |
| `environment` | string | 否 | 1–64，默认 `default` |
| `deviceId` | string | 否 | 遵循设备 ID 契约 |
| `key` | string | 自动指纹时 | 1–128，稳定故障类型 |
| `severity` | enum | fire | 五级严重程度 |
| `title` | string | fire | 1–256 |
| `description` | string | 否 | 最大 4,096 字符 |
| `labels` | map | 否 | 最多 32 对 |
| `annotations` | map | 否 | 最多 32 对 |
| `links` | array | 否 | 最多 8 条 |
| `occurredAt` | datetime | 否 | RFC 3339 |
| `sequence` | integer | 否 | 来源内、同指纹单调递增 |
| `expiresAt` | datetime | 否 | 绝对过期时间 |
| `heartbeatTtlSeconds` | integer | 否 | 30–604800 |
| `notify` | boolean | 否 | 调用方通知意愿 |
| `notifyOn` | array | 否 | 允许请求的通知类型 |
| `routeTags` | string[] | 否 | 最多 8 个授权路由标签 |
| `bypassCooldown` | boolean | 否 | 默认 false，需特殊权限 |
| `resolution` | string | resolve | 可选，最多 2,048 字符 |
| `expectedRevision` | integer | 否 | 乐观并发保护 |

标签键：

```text
^[A-Za-z_][A-Za-z0-9_.-]{0,63}$
```

标签值最大 256 字符，注释值最大 1,024 字符。所有 Map 仅接受字符串值。

拒绝 `__proto__`、`constructor`、`prototype` 等危险键名。

### 7.4 JSON Schema

建议以 JSON Schema Draft 2020-12 描述外部协议，服务端使用 Zod 严格校验，并通过契约测试保证两者一致。

以下为单条事件的完整结构 Schema。动态权限、时间先后及身份一致性由服务层继续校验。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "urn:guanlan:alerts:v1:event",
  "type": "object",
  "additionalProperties": false,
  "required": ["action"],
  "$defs": {
    "id": {
      "type": "string",
      "minLength": 1,
      "maxLength": 128,
      "pattern": "^[A-Za-z0-9][A-Za-z0-9._:-]*$"
    },
    "labelName": {
      "type": "string",
      "pattern": "^[A-Za-z_][A-Za-z0-9_.-]{0,63}$",
      "not": {
        "enum": ["__proto__", "constructor", "prototype"]
      }
    },
    "severity": {
      "enum": [
        "info",
        "warning",
        "error",
        "critical",
        "emergency"
      ]
    },
    "dateTime": {
      "type": "string",
      "format": "date-time"
    },
    "link": {
      "type": "object",
      "additionalProperties": false,
      "required": ["type", "title", "url"],
      "properties": {
        "type": {
          "enum": ["runbook", "dashboard", "logs", "other"]
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 128
        },
        "url": {
          "type": "string",
          "format": "uri",
          "pattern": "^https://",
          "maxLength": 2048
        }
      }
    }
  },
  "properties": {
    "eventId": {
      "$ref": "#/$defs/id"
    },
    "action": {
      "enum": ["fire", "update", "heartbeat", "resolve"]
    },
    "incidentId": {
      "type": "string",
      "format": "uuid"
    },
    "fingerprint": {
      "type": "string",
      "minLength": 1,
      "maxLength": 256
    },
    "service": {
      "type": "string",
      "minLength": 1,
      "maxLength": 128
    },
    "environment": {
      "type": "string",
      "minLength": 1,
      "maxLength": 64
    },
    "deviceId": {
      "type": "string",
      "minLength": 1,
      "maxLength": 128
    },
    "key": {
      "$ref": "#/$defs/id"
    },
    "severity": {
      "$ref": "#/$defs/severity"
    },
    "title": {
      "type": "string",
      "minLength": 1,
      "maxLength": 256
    },
    "description": {
      "type": "string",
      "maxLength": 4096
    },
    "labels": {
      "type": "object",
      "maxProperties": 32,
      "propertyNames": {
        "$ref": "#/$defs/labelName"
      },
      "additionalProperties": {
        "type": "string",
        "maxLength": 256
      }
    },
    "annotations": {
      "type": "object",
      "maxProperties": 32,
      "propertyNames": {
        "$ref": "#/$defs/labelName"
      },
      "additionalProperties": {
        "type": "string",
        "maxLength": 1024
      }
    },
    "links": {
      "type": "array",
      "maxItems": 8,
      "items": {
        "$ref": "#/$defs/link"
      }
    },
    "occurredAt": {
      "$ref": "#/$defs/dateTime"
    },
    "sequence": {
      "type": "integer",
      "minimum": 0,
      "maximum": 9007199254740991
    },
    "expectedRevision": {
      "type": "integer",
      "minimum": 1,
      "maximum": 9007199254740991
    },
    "expiresAt": {
      "$ref": "#/$defs/dateTime"
    },
    "heartbeatTtlSeconds": {
      "type": "integer",
      "minimum": 30,
      "maximum": 604800
    },
    "notify": {
      "type": "boolean"
    },
    "notifyOn": {
      "type": "array",
      "minItems": 1,
      "maxItems": 5,
      "uniqueItems": true,
      "items": {
        "enum": [
          "firing",
          "severity_increased",
          "repeat",
          "resolved",
          "expired"
        ]
      }
    },
    "routeTags": {
      "type": "array",
      "minItems": 1,
      "maxItems": 8,
      "uniqueItems": true,
      "items": {
        "type": "string",
        "pattern": "^[a-z][a-z0-9_-]{0,63}$"
      }
    },
    "bypassCooldown": {
      "type": "boolean",
      "default": false
    },
    "resolution": {
      "type": "string",
      "maxLength": 2048
    }
  },
  "allOf": [
    {
      "not": {
        "required": ["expiresAt", "heartbeatTtlSeconds"]
      }
    },
    {
      "if": {
        "properties": {
          "action": {"const": "fire"}
        }
      },
      "then": {
        "required": ["service", "severity", "title"],
        "anyOf": [
          {"required": ["fingerprint"]},
          {"required": ["key"]}
        ],
        "not": {
          "required": ["incidentId"]
        }
      },
      "else": {
        "anyOf": [
          {"required": ["incidentId"]},
          {"required": ["fingerprint"]},
          {"required": ["service", "key"]}
        ]
      }
    },
    {
      "if": {
        "properties": {
          "action": {"const": "heartbeat"}
        }
      },
      "then": {
        "propertyNames": {
          "enum": [
            "eventId",
            "action",
            "incidentId",
            "fingerprint",
            "service",
            "environment",
            "deviceId",
            "key",
            "labels",
            "occurredAt",
            "sequence",
            "expectedRevision",
            "expiresAt",
            "heartbeatTtlSeconds"
          ]
        }
      }
    },
    {
      "if": {
        "properties": {
          "action": {"const": "resolve"}
        }
      },
      "then": {
        "propertyNames": {
          "enum": [
            "eventId",
            "action",
            "incidentId",
            "fingerprint",
            "service",
            "environment",
            "deviceId",
            "key",
            "labels",
            "occurredAt",
            "sequence",
            "expectedRevision",
            "resolution",
            "notify",
            "notifyOn",
            "routeTags",
            "bypassCooldown"
          ]
        }
      },
      "else": {
        "not": {
          "required": ["resolution"]
        }
      }
    }
  ]
}
```

补充服务层校验：

- 单条请求至少提供 `eventId` 或 `Idempotency-Key`。
- 二者同时存在时值必须一致。
- `update` 至少包含一个可变字段。
- 新建事故时验证身份字段完整性。
- 明确提供 `incidentId` 及其他定位字段时必须指向同一对象。
- `notify:false` 与 `bypassCooldown:true` 同时出现时返回字段冲突。
- 时间必须合法，不能接受无时区时间。
- URL 禁止嵌入用户凭据。
- API 层拒绝重复 JSON 属性名及超深嵌套。

### 7.5 单条成功响应

首次触发返回 `201 Created`：

```json
{
  "ok": true,
  "requestId": "request-001",
  "eventId": "backup-20261227-failed-001",
  "receiptId": "11111111-1111-4111-8111-111111111111",
  "incidentId": "22222222-2222-4222-8222-222222222222",
  "result": "created",
  "status": "firing",
  "severity": "critical",
  "revision": 1,
  "occurrenceCount": 1,
  "acceptedAt": "2026-12-27T02:00:01.000Z",
  "deduplicated": false,
  "idempotentReplay": false,
  "notification": {
    "requested": true,
    "decision": "queued",
    "reason": null,
    "queuedCount": 1,
    "deferredCount": 0,
    "suppressedCount": 0,
    "nextAttemptAt": null
  }
}
```

重复触发、更新、心跳和恢复成功均返回 `200 OK`。

成功响应结构：

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "urn:guanlan:alerts:v1:receipt",
  "type": "object",
  "additionalProperties": false,
  "required": [
    "ok",
    "requestId",
    "eventId",
    "receiptId",
    "incidentId",
    "result",
    "status",
    "severity",
    "revision",
    "occurrenceCount",
    "acceptedAt",
    "deduplicated",
    "idempotentReplay",
    "notification"
  ],
  "properties": {
    "ok": {"const": true},
    "requestId": {"type": "string"},
    "eventId": {"type": "string"},
    "receiptId": {"type": "string", "format": "uuid"},
    "incidentId": {"type": "string", "format": "uuid"},
    "result": {
      "enum": [
        "created",
        "merged",
        "updated",
        "heartbeat",
        "resolved",
        "already_resolved"
      ]
    },
    "status": {
      "enum": ["firing", "resolved", "expired"]
    },
    "severity": {
      "enum": ["info", "warning", "error", "critical", "emergency"]
    },
    "revision": {"type": "integer", "minimum": 1},
    "occurrenceCount": {"type": "integer", "minimum": 1},
    "acceptedAt": {"type": "string", "format": "date-time"},
    "deduplicated": {"type": "boolean"},
    "idempotentReplay": {"type": "boolean"},
    "notification": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "requested",
        "decision",
        "reason",
        "queuedCount",
        "deferredCount",
        "suppressedCount",
        "nextAttemptAt"
      ],
      "properties": {
        "requested": {"type": "boolean"},
        "decision": {
          "enum": ["queued", "deferred", "suppressed", "mixed"]
        },
        "reason": {"type": ["string", "null"]},
        "queuedCount": {"type": "integer", "minimum": 0},
        "deferredCount": {"type": "integer", "minimum": 0},
        "suppressedCount": {"type": "integer", "minimum": 0},
        "nextAttemptAt": {
          "type": ["string", "null"],
          "format": "date-time"
        }
      }
    }
  }
}
```

### 7.6 只记录、不通知

```json
{
  "eventId": "sync-warning-001",
  "action": "fire",
  "service": "file-sync",
  "key": "queue-depth",
  "severity": "warning",
  "title": "同步队列积压",
  "notify": false
}
```

对应回执：

```json
{
  "requested": false,
  "decision": "suppressed",
  "reason": "caller_disabled",
  "queuedCount": 0,
  "deferredCount": 0,
  "suppressedCount": 0,
  "nextAttemptAt": null
}
```

告警仍然展示在告警中心。

### 7.7 更新事故

```json
{
  "eventId": "backup-update-102",
  "action": "update",
  "incidentId": "22222222-2222-4222-8222-222222222222",
  "severity": "critical",
  "description": "目标存储已恢复连接，等待重新备份。",
  "annotations": {
    "retryCount": "4"
  },
  "sequence": 102,
  "notify": false
}
```

更新规则：

- 省略的可变字段保持原值。
- `annotations` 和 `links` 按整个字段替换，空对象或空数组表示清除。
- 自动指纹使用的标签、服务、环境等身份字段不可直接变更。
- `notify:false` 将事故切换为只记录，并取消尚未发送的普通通知。

### 7.8 心跳

```json
{
  "eventId": "backup-heartbeat-103",
  "action": "heartbeat",
  "incidentId": "22222222-2222-4222-8222-222222222222",
  "sequence": 103,
  "heartbeatTtlSeconds": 900
}
```

心跳只刷新活跃时间及租期，不产生常规通知、不增加故障触发次数。

### 7.9 恢复事故

```json
{
  "eventId": "backup-resolved-104",
  "action": "resolve",
  "incidentId": "22222222-2222-4222-8222-222222222222",
  "sequence": 104,
  "resolution": "重新执行备份成功，校验通过。",
  "notify": true
}
```

建议调用方保留首次返回的 `incidentId`，后续更新和恢复优先使用该 ID。

### 7.10 批量接入

```http
POST /api/alerts/v1/events/batch
```

```json
{
  "events": [
    {
      "eventId": "batch-event-001",
      "action": "fire",
      "service": "backup",
      "key": "backup-failed",
      "severity": "error",
      "title": "备份失败",
      "notify": true
    },
    {
      "eventId": "batch-event-002",
      "action": "fire",
      "service": "file-sync",
      "key": "queue-depth",
      "severity": "warning",
      "title": "同步队列积压",
      "notify": false
    }
  ]
}
```

批量请求 Schema：

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "additionalProperties": false,
  "required": ["events"],
  "properties": {
    "events": {
      "type": "array",
      "minItems": 1,
      "maxItems": 100,
      "items": {
        "allOf": [
          {"$ref": "urn:guanlan:alerts:v1:event"},
          {"required": ["eventId"]}
        ]
      }
    }
  }
}
```

批量采用逐项事务：

- 每条必须独立提供 `eventId`。
- 不接受批次级 `Idempotency-Key`，避免批次与单项语义冲突。
- 同一指纹按请求顺序处理。
- 不同指纹允许受限并行。
- 同一批中的重复事件 ID 返回对应项冲突。
- 全部结果按原始输入顺序返回。
- 一条失败不回滚其他已成功项。

响应：

```json
{
  "ok": true,
  "requestId": "batch-request-001",
  "summary": {
    "total": 2,
    "accepted": 1,
    "replayed": 0,
    "failed": 1
  },
  "results": [
    {
      "index": 0,
      "eventId": "batch-event-001",
      "statusCode": 201,
      "ok": true,
      "incidentId": "33333333-3333-4333-8333-333333333333",
      "result": "created",
      "notificationDecision": "queued"
    },
    {
      "index": 1,
      "eventId": "batch-event-002",
      "statusCode": 403,
      "ok": false,
      "error": "service_not_allowed",
      "retryable": false
    }
  ]
}
```

批量响应约束：

```text
BatchResponse {
  ok: true
  requestId: string
  summary: {
    total: integer
    accepted: integer
    replayed: integer
    failed: integer
  }
  results: Array<BatchSuccess | BatchFailure>
}

BatchSuccess {
  index: integer
  eventId: string
  statusCode: 200 | 201
  ok: true
  incidentId: UUID
  result: Receipt.result
  notificationDecision: Receipt.notification.decision
}

BatchFailure {
  index: integer
  eventId: string | null
  statusCode: integer
  ok: false
  error: ErrorCode
  retryable: boolean
  retryAfterSeconds?: integer
}
```

合法批次统一返回 HTTP 200，由调用方检查逐项结果。认证失败、请求体过大和整体配额不足直接返回对应 HTTP 错误，不执行任何一项。

---

## 8. 指纹、去重与幂等

### 8.1 两类去重

| 机制 | 解决的问题 |
|---|---|
| 指纹去重 | 同一个问题被反复上报 |
| 幂等去重 | 同一条请求因网络重试被重复提交 |

两者必须同时存在。

### 8.2 显式指纹

调用方提供稳定指纹：

```json
{
  "fingerprint": "production-backup-space"
}
```

内部规范化：

```text
SHA256(
  UTF8(
    JSON(["v1", sourceId, "explicit", fingerprint])
  )
)
```

不同来源的同名指纹完全隔离。

显式指纹首次创建事故时绑定服务和环境。后续提供冲突身份字段时返回 `409 fingerprint_identity_conflict`。

### 8.3 自动指纹

未提供显式指纹时，使用：

```text
[
  "v1",
  sourceId,
  "auto",
  service,
  environment,
  deviceId | null,
  key,
  sortedLabelPairs
]
```

规范化过程：

1. 按 Schema 验证字符串。
2. 身份字符串采用一致的 Unicode NFC 规范化，设备 ID 保留现有精确身份语义。
3. 缺失环境为 `default`。
4. 缺失设备为 `null`。
5. 标签按 ASCII 键名排序。
6. 使用无多余空格的 JSON 数组序列化。
7. 按 UTF-8 编码后计算 SHA-256。

以下字段不参与指纹：

- severity
- title
- description
- annotations
- links
- occurredAt
- eventId
- sequence
- notify
- routeTags

建议将时间、次数、错误堆栈等易变数据放进 `annotations`。

### 8.4 指纹测试向量

输入：

```json
[
  "v1",
  "11111111-1111-4111-8111-111111111111",
  "auto",
  "queue",
  "prod",
  null,
  "lag",
  [["region", "east"]]
]
```

去除格式化空格后，预期 SHA-256：

```text
ea813d4f58a0fa3b847a6c8c997656a02740597ec6f1ba7f9845edf92b86f11a
```

该向量及标签重排、设备大小写和来源隔离已在本次设计阶段使用合成数据核算。

### 8.5 幂等行为

建议默认幂等保留期为 7 天，允许管理员配置为 24 小时至 30 天。

| 情况 | 处理 |
|---|---|
| 相同来源、相同幂等键、相同请求 | 返回原始业务回执 |
| 相同来源、相同幂等键、不同请求 | 409 |
| 不同来源使用相同幂等键 | 相互独立 |
| 同一事件并发提交 | 只允许一次业务提交 |
| 已提交后连接中断 | 使用相同幂等键重试 |
| 幂等记录已过期 | 按新事件处理，仍执行指纹去重 |

请求摘要基于规范化的业务请求计算，排除请求追踪 ID 等传输级字段。

回放时：

- 不增加触发次数。
- 不刷新 TTL。
- 不重复创建历史事件。
- 不重复发送通知。
- `idempotentReplay` 标记为 `true`。

### 8.6 并发和乱序

建议支持 `sequence` 和 `expectedRevision`。

- 同一来源、同一指纹使用单调递增业务序号。
- 已启用序号的身份要求后续生命周期事件继续提供。
- 幂等检查优先于序号检查。
- 小于或等于水位的新事件返回 `409 stale_event`。
- `expectedRevision` 不匹配返回 `409 revision_conflict`。
- 旧事故的 `resolve` 不得影响新事故。
- 无序号时使用服务器接收顺序，并通过 `incidentId` 保护恢复操作。
- 仅按指纹恢复存在多代事故时，应要求精确事故 ID 或有效业务序号。

---

## 9. 自动过期与恢复

### 9.1 支持两种方式

#### 固定结束时间

```json
{
  "expiresAt": "2026-12-27T04:00:00.000Z"
}
```

#### 心跳租期

```json
{
  "heartbeatTtlSeconds": 300
}
```

两者互斥。

心跳租期通过服务器接收时间计算：

```text
expiresAt = receivedAt + heartbeatTtlSeconds
```

有效的重复 `fire` 和 `heartbeat` 可以刷新租期。普通描述更新不自动延长租期。

### 9.2 到期语义

建议默认使用 `expired` 表示上报停止或租期结束。

该状态与 `resolved` 区分，避免调用方崩溃后被错误展示为服务已恢复。

来源可明确配置：

| 策略 | 行为 |
|---|---|
| `expire` | 标记已过期，默认 |
| `resolve` | 到期后自动恢复，并标记自动恢复原因 |
| `stale` | 保留故障活动状态，标记数据陈旧并允许升级提醒 |

`stale` 建议第二阶段实现，使用独立的陈旧标记。

### 9.3 扫描任务

新增：

```text
AlertExpiryWorker
```

- 默认每 15 秒扫描一次。
- 单次最多处理 200 个到期事故。
- 使用数据库索引查找。
- 在事务中重新检查状态及过期时间。
- 与心跳并发时以最终有效租期为准。
- 使用 `nonOverlappingTask` 防止本进程重叠。
- 重启后继续处理遗漏的到期任务。

---

## 10. 查询和状态接口

### 10.1 能力发现

```http
GET /api/alerts/v1/capabilities
```

```json
{
  "apiVersion": "v1",
  "enabled": true,
  "features": {
    "batch": true,
    "heartbeat": true,
    "ack": true,
    "silence": true,
    "notifications": true
  },
  "scopes": [
    "alerts:write",
    "alerts:read",
    "notifications:request"
  ],
  "limits": {
    "maxEventBytes": 32768,
    "maxBatchBytes": 524288,
    "maxBatchItems": 100,
    "maxSeverity": "critical",
    "maxHeartbeatTtlSeconds": 604800
  },
  "allowedRouteTags": ["operations"]
}
```

### 10.2 列表查询

```http
GET /api/alerts/v1/incidents?status=firing&severity=critical&limit=50
```

支持查询参数：

| 参数 | 类型 |
|---|---|
| `status` | firing / resolved / expired |
| `severity` | 五级严重程度 |
| `minSeverity` | 最低严重程度 |
| `service` | string |
| `environment` | string |
| `deviceId` | string |
| `acknowledged` | boolean |
| `silenced` | boolean |
| `from` | RFC 3339 |
| `to` | RFC 3339 |
| `cursor` | opaque string |
| `limit` | 1–100，默认 50 |

标签查询建议支持重复参数：

```text
label=region:east&label=component:scheduler
```

固定排序：

```text
lastChangedAt DESC, incidentId DESC
```

游标绑定来源、过滤条件和排序位置，禁止客户端直接传入 SQL 偏移。

响应：

```json
{
  "items": [
    {
      "incidentId": "22222222-2222-4222-8222-222222222222",
      "service": "backup",
      "environment": "production",
      "deviceId": "backup-node",
      "severity": "critical",
      "status": "firing",
      "title": "生产环境每日备份失败",
      "acknowledged": false,
      "silenced": false,
      "occurrenceCount": 3,
      "firstFiredAt": "2026-12-27T02:00:00.000Z",
      "lastSeenAt": "2026-12-27T02:10:00.000Z",
      "lastChangedAt": "2026-12-27T02:05:00.000Z",
      "revision": 4
    }
  ],
  "nextCursor": null,
  "hasMore": false
}
```

### 10.3 查询 DTO 契约

```typescript
type Severity =
  | "info"
  | "warning"
  | "error"
  | "critical"
  | "emergency"

type IncidentStatus =
  | "firing"
  | "resolved"
  | "expired"

interface IncidentSummary {
  incidentId: string
  service: string
  environment: string
  deviceId: string | null
  severity: Severity
  status: IncidentStatus
  title: string
  acknowledged: boolean
  silenced: boolean
  occurrenceCount: number
  firstFiredAt: string
  lastSeenAt: string
  lastChangedAt: string
  revision: number
}

interface IncidentDetail extends IncidentSummary {
  key: string | null
  description: string
  labels: Record<string, string>
  annotations: Record<string, string>
  links: AlertLink[]
  expiresAt: string | null
  resolvedAt: string | null
  resolution: string | null
  resolutionReason: string | null
  acknowledgedAt: string | null
  acknowledgedUntil: string | null
  notificationIntent: {
    notify: boolean
    notifyOn: NotificationEvent[]
    routeTags: string[]
  }
}

interface AlertLink {
  type: "runbook" | "dashboard" | "logs" | "other"
  title: string
  url: string
}

type NotificationEvent =
  | "firing"
  | "severity_increased"
  | "repeat"
  | "resolved"
  | "expired"

interface AlertTimelineEvent {
  id: string
  incidentId: string
  type: string
  revision: number
  occurredAt: string
  receivedAt: string
  actorType: "source" | "console" | "system"
  changes: Record<string, unknown>
  notificationDecision: string | null
}

interface CursorPage<T> {
  items: T[]
  nextCursor: string | null
  hasMore: boolean
}

interface NotificationStatus {
  deliveryId: string
  eventId: string
  type: NotificationEvent
  state:
    | "queued"
    | "deferred"
    | "leased"
    | "delivered"
    | "retry"
    | "dead"
    | "cancelled"
  attempts: number
  nextAttemptAt: string | null
  deliveredAt: string | null
  errorCode: string | null
}
```

外部查询响应不返回管理员身份、密钥、内部路由配置、目标 URL 或通知接收人的详细信息。

### 10.4 确认告警

```http
POST /api/alerts/v1/incidents/{incidentId}/ack
```

```json
{
  "comment": "已开始排查",
  "durationSeconds": 3600,
  "expectedRevision": 4
}
```

返回更新后的 `IncidentDetail`。

取消确认：

```http
POST /api/alerts/v1/incidents/{incidentId}/unack
```

```json
{
  "expectedRevision": 5
}
```

### 10.5 静默告警

```http
POST /api/alerts/v1/incidents/{incidentId}/silences
```

```json
{
  "durationSeconds": 1800,
  "reason": "计划维护"
}
```

返回：

```json
{
  "silenceId": "44444444-4444-4444-8444-444444444444",
  "incidentId": "22222222-2222-4222-8222-222222222222",
  "startsAt": "2026-12-27T02:30:00.000Z",
  "endsAt": "2026-12-27T03:00:00.000Z",
  "active": true
}
```

来源密钥默认只能静默本来源的特定事故，最长建议 24 小时。

跨来源静默、服务级维护和永久规则仅开放给控制台管理接口。

---

## 11. 错误模型与限流

### 11.1 错误结构

保留现有 Web API 客户端可识别的顶层 `error` 字段。

```json
{
  "ok": false,
  "error": "invalid_payload",
  "message": "告警请求包含无效字段",
  "requestId": "request-002",
  "retryable": false,
  "details": [
    {
      "path": "severity",
      "code": "invalid_enum"
    }
  ]
}
```

错误 Schema：

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": [
    "ok",
    "error",
    "message",
    "requestId",
    "retryable"
  ],
  "properties": {
    "ok": {"const": false},
    "error": {
      "type": "string",
      "pattern": "^[a-z][a-z0-9_]*$"
    },
    "message": {
      "type": "string",
      "maxLength": 512
    },
    "requestId": {"type": "string"},
    "retryable": {"type": "boolean"},
    "retryAfterSeconds": {
      "type": "integer",
      "minimum": 1
    },
    "details": {
      "type": "array",
      "maxItems": 32,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["path", "code"],
        "properties": {
          "path": {"type": "string"},
          "code": {"type": "string"}
        }
      }
    }
  }
}
```

### 11.2 错误码

| HTTP | error | 含义 |
|---|---|---|
| 400 | `invalid_json` | JSON 无法解析 |
| 400 | `missing_idempotency_key` | 缺少幂等标识 |
| 400 | `https_required` | 连接不符合安全要求 |
| 401 | `invalid_ingest_key` | 密钥无效、过期、撤销或来源停用 |
| 403 | `insufficient_scope` | 权限不足 |
| 403 | `service_not_allowed` | 服务超出授权范围 |
| 403 | `severity_not_allowed` | 严重程度超限 |
| 403 | `route_not_allowed` | 未授权路由 |
| 404 | `incident_not_found` | 事故不存在或不可见 |
| 404 | `event_not_found` | 事件不存在或不可见 |
| 409 | `idempotency_conflict` | 幂等键内容冲突 |
| 409 | `fingerprint_identity_conflict` | 指纹身份冲突 |
| 409 | `revision_conflict` | 版本冲突 |
| 409 | `stale_event` | 旧事件 |
| 409 | `incident_closed` | 事故已结束 |
| 413 | `payload_too_large` | 请求体过大 |
| 415 | `unsupported_media_type` | 不支持的内容类型或编码 |
| 422 | `invalid_payload` | 业务字段不合法 |
| 422 | `invalid_device_reference` | 设备引用无效 |
| 429 | `rate_limited` | 限流 |
| 503 | `alerts_unavailable` | 告警子系统不可用 |
| 503 | `ingest_capacity_exceeded` | 持久化容量或队列达到保护阈值 |

所有 429 响应包含 `Retry-After`。

对于明确请求越权通知的输入，返回 403，整条请求不提交，避免调用方误以为已按照预期处理。

### 11.3 推荐默认限额

所有数值均为待压测的初始设计值。

| 限额 | 默认值 |
|---|---:|
| 单条请求 | 32 KiB |
| 批量请求 | 512 KiB |
| 批量事件数量 | 100 |
| 单来源持续接入 | 600 事件/分钟 |
| 单密钥持续接入 | 300 事件/分钟 |
| 单密钥突发 | 60 事件 |
| 单来源活跃事故 | 5,000 |
| 单来源新增身份 | 1,000/小时 |
| 查询 | 120 次/分钟/密钥 |
| 单来源静默规则 | 100 条 |
| 单渠道通知速率 | 30 次/分钟 |
| 单来源通知速率 | 60 次/分钟 |

批量提交按事件数量计费，避免借助批量接口绕过事件限流。

建议额外提供：

```http
RateLimit-Limit: 300
RateLimit-Remaining: 285
RateLimit-Reset: 42
```

当前 Fastify 全局请求上限为 4 MiB，Nginx 代理上限为 10 MiB。告警接口必须单独设置更低限制。

现有 `http-compression.ts` 带全局 gzip 预处理。第一阶段建议对告警路由在 `onRequest` 阶段拒绝压缩请求体，避免进入全局解压流程，后续需要压缩时再引入受限解压。

---

## 12. 通知管道设计

### 12.1 调用方通知意愿

建议第一版使用三个主要字段：

```json
{
  "notify": true,
  "notifyOn": ["firing", "resolved"],
  "routeTags": ["operations"]
}
```

以及受限的高级字段：

```json
{
  "bypassCooldown": true
}
```

第一阶段暂不增加 `notificationMode`，避免布尔值与枚举同时出现时语义冲突。

### 12.2 `notify` 语义

| 操作 | `true` | `false` | 省略 |
|---|---|---|---|
| 首次 fire | 请求通知 | 只记录 | 来源默认值 |
| 重复 fire | 允许本次及后续通知 | 切换为只记录 | 继承事故意愿 |
| update | 更新为允许通知 | 切换为只记录 | 继承事故意愿 |
| heartbeat | 不允许提交此字段 | 不允许提交此字段 | 保持不变 |
| resolve | 请求恢复通知 | 本次恢复不通知 | 继承事故意愿 |

推荐新来源的 `default_notify` 为 `false`。

对于没有 `notifications:request` 权限的密钥：

- 未提交 `notify` 时有效默认值为 false。
- 明确提交 `notify:true` 时返回 403。
- 允许通过 `notify:false` 提交记录型告警。

### 12.3 `notifyOn` 支持的事件

| 值 | 说明 |
|---|---|
| `firing` | 首次触发 |
| `severity_increased` | 严重程度升高 |
| `repeat` | 未恢复的定期提醒 |
| `resolved` | 明确恢复 |
| `expired` | 租期到期 |

默认：

```json
["firing", "severity_increased", "resolved"]
```

普通 `update`、重复 `fire` 和 `heartbeat` 不会自行产生新通知。

当事故由只记录切换为允许通知时，如果此次仍处于活动状态，允许产生一次新的首次提醒，仍受所有服务器策略限制。

### 12.4 通知决策优先级

由高到低：

| 优先级 | 策略 | 调用方可否绕过 |
|---:|---|---|
| 1 | 系统通知总开关 | 否 |
| 2 | 来源停用、凭据权限及授权上限 | 否 |
| 3 | 调用方 `notify:false` | 否 |
| 4 | 已结束事故及失效任务检查 | 否 |
| 5 | 管理员静默、维护窗口 | 否 |
| 6 | 确认状态相关策略 | 否 |
| 7 | `notifyOn` 和路由允许事件 | 否 |
| 8 | 严重程度和标签匹配 | 否 |
| 9 | 免打扰时间 | 仅管理员预设例外 |
| 10 | 全局、来源、渠道硬限流 | 否 |
| 11 | 普通冷却时间 | 特殊 Scope 且路由允许 |
| 12 | 重复提醒间隔 | 按路由策略 |
| 13 | 创建 Outbox 投递任务 | — |

明确约束：

- 系统策略不得强制发送调用方明确关闭的通知。
- `bypassCooldown` 不影响硬限流、静默、安全限制和总开关。
- `critical` 或 `emergency` 不自动绕过免打扰。
- 明确指定未授权路由时拒绝接入。
- 允许通知但尚未配置可用渠道时，告警正常入库，回执注明 `no_matching_route` 或 `no_enabled_channel`。

### 12.5 抑制原因

建议统一返回机器可读原因：

```text
caller_disabled
globally_disabled
source_disabled
event_not_selected
severity_below_threshold
no_matching_route
no_enabled_channel
silenced
maintenance_window
acknowledged
quiet_hours
cooldown
hard_rate_limit
already_queued
already_delivered
no_previous_firing_delivery
incident_closed
```

### 12.6 通知决策示例

| 场景 | 结果 |
|---|---|
| `notify:false`，严重程度 emergency | 记录，不发送 |
| `notify:true`，没有通知渠道 | 记录，返回渠道缺失 |
| `notify:true`，命中维护窗口 | 记录，静默 |
| `notify:true`，普通冷却中 | 记录，抑制重复通知 |
| `notify:true`，命中免打扰时间 | 按路由延迟或丢弃本次通知 |
| `notify:true`，严重程度升级 | 根据路由决定升级通知 |
| 告警已确认 | 停止普通重复提醒 |
| 恢复前没有实际发出故障通知 | 默认不单独发送恢复通知 |
| 事故已恢复，首次通知仍在等待 | 取消待发送故障通知 |
| 已排队后更新为 `notify:false` | 取消未发送任务并停止后续提醒 |

已经交给第三方渠道并完成发送的消息无法撤回。正在发送的请求只能尽力取消，控制台需如实展示最终结果。

---

## 13. 路由、静默和免打扰

### 13.1 路由示例

```json
{
  "name": "生产服务故障",
  "routeTag": "operations",
  "enabled": true,
  "priority": 100,
  "match": {
    "sources": ["backup-service"],
    "services": ["backup", "file-sync"],
    "environments": ["production"],
    "minSeverity": "error",
    "labels": {
      "region": "east"
    }
  },
  "notifyOn": [
    "firing",
    "severity_increased",
    "resolved"
  ],
  "channels": [
    "55555555-5555-4555-8555-555555555555"
  ],
  "cooldownSeconds": 900,
  "repeatIntervalSeconds": 3600,
  "maxRepeats": 3,
  "allowCooldownBypass": false,
  "continueMatching": false,
  "quietHours": {
    "enabled": true,
    "timezone": "Asia/Shanghai",
    "days": [1, 2, 3, 4, 5, 6, 7],
    "start": "23:00",
    "end": "08:00",
    "mode": "defer",
    "bypassMinSeverity": "emergency"
  }
}
```

### 13.2 匹配规则

- 按优先级降序匹配，相同优先级按稳定 ID 排序。
- 不同条件组之间使用 AND。
- 同一条件组的多个允许值使用 OR。
- 所有标签条件需要同时满足。
- `continueMatching:false` 时停止后续匹配。
- 多条路由指向同一渠道时合并投递候选。
- 相同事故、同一事件、同一渠道仅创建一次投递。
- 调用方的 `routeTags` 只能缩小管理员允许的候选范围。
- 未提交 `routeTags` 时使用默认路由。

第一阶段建议只支持精确匹配、集合和最低严重程度，避免开放任意正则带来的复杂性与性能风险。

### 13.3 冷却与重复提醒

建议初始值：

| 策略 | 默认值 |
|---|---:|
| 普通冷却 | 15 分钟 |
| 升级通知最小间隔 | 5 分钟 |
| 重复提醒 | 默认关闭 |
| 启用后的重复提醒间隔 | 60 分钟 |
| 每事故最大重复提醒 | 3 次 |
| 恢复通知 | 默认开启，要求先前发出故障通知 |

冷却以 `(incidentId, channelId)` 持久化管理。

防抖建议按 `(identityId, channelId)` 增加跨事故短窗口，避免频繁触发和恢复造成消息风暴。

首次故障通知和恢复通知具有独立的去重身份。恢复通知不应被故障通知的普通冷却直接吞掉。

### 13.4 免打扰

支持：

- IANA 时区。
- 指定星期。
- 跨午夜时间段。
- `suppress` 和 `defer` 两种模式。
- 管理员配置的特定严重程度例外。

`defer` 行为：

1. 持久化延迟任务。
2. 将 `availableAt` 设为下一个允许发送时间。
3. 同事故、同渠道仅保留必要的待发送消息。
4. 到期重新读取事故和策略。
5. 已恢复且未发送首次故障通知时取消延迟通知。
6. 如果事故仍持续，发送最新摘要。

时间计算必须正确处理跨日、夏令时变化和时区配置修改。

### 13.5 静默与维护窗口

管理员可以创建以下范围的静默：

- 单个事故。
- 单个指纹。
- 指定来源。
- 指定服务。
- 指定环境。
- 指定设备。
- 标签匹配。
- 以上条件组合。

静默影响通知，不影响接入和历史。

默认静默结束后不补发整个维护窗口内的所有历史消息。管理员可以选择在结束时发送一条仍然活跃的告警摘要。

---

## 14. 通知渠道和可靠投递

### 14.1 渠道分阶段计划

| 渠道 | 优先级 | 阶段 |
|---|---|---|
| Generic Webhook | P0 | 第一阶段 |
| Telegram Bot | P1 | 第二阶段 |
| Bark | P1 | 第二阶段 |
| ntfy | P1 | 第二阶段 |
| Email / SMTP | P1 | 第二阶段 |
| 企业微信 / 飞书 / 钉钉 | P2 | 后续扩展 |
| Web Push | P2 | 后续扩展 |
| APNs / Android Push | P2 | 后续扩展 |

通用 Webhook 具备最高的适配价值，可先连接已有自动化和消息平台。

### 14.2 Provider 接口

建议新增：

```typescript
interface NotificationProvider<TConfig> {
  readonly kind: string

  validateConfig(input: unknown): TConfig

  redactConfig(config: TConfig): Record<string, unknown>

  send(
    message: NotificationMessage,
    config: TConfig,
    context: DeliveryContext
  ): Promise<DeliveryResult>
}

interface DeliveryContext {
  deliveryId: string
  attempt: number
  timeoutMs: number
  signal: AbortSignal
}

type DeliveryResult =
  | {
      ok: true
      providerMessageRef?: string
    }
  | {
      ok: false
      retryable: boolean
      errorCode: string
      retryAfterSeconds?: number
      httpStatus?: number
    }
```

Provider 只负责消息格式、实际发送和结果分类。重试、调度和持久化由公共 Worker 负责。

### 14.3 通用 Webhook 消息契约

```json
{
  "schemaVersion": 1,
  "deliveryId": "66666666-6666-4666-8666-666666666666",
  "event": "firing",
  "sentAt": "2026-12-27T02:00:02.000Z",
  "source": {
    "name": "备份服务"
  },
  "incident": {
    "id": "22222222-2222-4222-8222-222222222222",
    "status": "firing",
    "severity": "critical",
    "service": "backup",
    "environment": "production",
    "title": "生产环境每日备份失败",
    "description": "备份任务已连续失败三次。",
    "occurrenceCount": 3,
    "firstFiredAt": "2026-12-27T02:00:00.000Z",
    "resolvedAt": null
  }
}
```

默认只发送必要字段，设备 ID、标签、注释和业务链接由管理员选择是否包含。

建议发送请求头：

```http
Content-Type: application/json
X-Guanlan-Event: firing
X-Guanlan-Delivery-Id: <delivery-id>
X-Guanlan-Timestamp: <unix-seconds>
X-Guanlan-Signature: <versioned-signature>
```

Webhook 支持使用独立渠道签名密钥以及标准库 HMAC-SHA256 对时间戳和原始请求正文签名。

同一个 `deliveryId` 在重试时保持不变，方便接收方去重。

### 14.4 Outbox 状态机

```mermaid
stateDiagram-v2
    [*] --> Queued
    Queued --> Leased
    Deferred --> Leased
    Retry --> Leased
    Leased --> Delivered
    Leased --> Retry
    Leased --> Dead
    Leased --> Cancelled
    Queued --> Cancelled
    Deferred --> Cancelled
    Retry --> Cancelled
    Delivered --> [*]
    Dead --> [*]
    Cancelled --> [*]
```

### 14.5 Worker 任务领取

MySQL 模式建议：

1. 查询到期的 `queued`、`deferred`、`retry` 任务。
2. 使用短事务和 `FOR UPDATE SKIP LOCKED` 领取。
3. 写入随机租约标识及租约截止时间。
4. 提交事务。
5. 重新检查事故状态、静默、通知意愿、渠道和系统开关。
6. 在数据库事务之外调用 Provider。
7. 使用租约标识条件更新最终状态。
8. 写入投递历史。
9. 租约超时后允许重新领取。

MySQL 的锁定读取和 `SKIP LOCKED` 适合此类队列消费场景，详见 [MySQL 8.0 Locking Reads](https://dev.mysql.com/doc/refman/8.0/en/innodb-locking-reads.html)。

建议参数：

| 参数 | 默认值 |
|---|---:|
| Worker 扫描间隔 | 2 秒 |
| 单次领取 | 20 条 |
| 全局并发 | 4 |
| 单渠道并发 | 2 |
| 单次 HTTP 总超时 | 10 秒 |
| 任务租约 | 60 秒 |
| 最大尝试次数 | 6 |
| 最大排队等待 | 24 小时 |

### 14.6 重试策略

推荐退避：

```text
首次立即发送
第 2 次 30 秒后
第 3 次 2 分钟后
第 4 次 10 分钟后
第 5 次 30 分钟后
第 6 次 2 小时后
```

加入随机抖动，避免集中重试。

| 结果 | 行为 |
|---|---|
| HTTP 2xx | 已投递 |
| HTTP 3xx | 禁止跟随重定向，失败 |
| HTTP 400 | 永久失败 |
| HTTP 401 / 403 | 配置异常，停止普通重试 |
| HTTP 408 | 重试 |
| HTTP 429 | 尊重受上限约束的 Retry-After |
| HTTP 5xx | 重试 |
| DNS 临时失败 | 重试 |
| 连接超时 | 重试 |
| TLS 校验失败 | 安全失败 |
| URL 安全策略拒绝 | 安全失败 |
| 重试耗尽 | 进入死信 |

系统提供至少一次投递语义。

Worker 在发送成功后、写回数据库前崩溃时，第三方可能再次收到同一条消息。必须通过稳定 `deliveryId`、接收方幂等和投递历史降低重复影响，不能向用户承诺绝对只发送一次。

### 14.7 渠道异常保护

- 连续失败触发短期熔断。
- 定期重新探测可恢复渠道。
- 每个渠道独立限流和并发。
- 一条异常渠道不阻塞其他渠道。
- 死信支持管理员手动重试。
- 手动重试仍需重新执行安全和策略检查。
- 通知系统自身失败优先显示为控制台系统状态，避免通知故障递归触发告警风暴。

---

## 15. 控制台管理 API

路径统一为：

```text
/api/admin/alerts/v1
```

### 15.1 接口清单

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/capabilities` | 功能开关、版本和权限 |
| GET | `/summary` | 活跃、未确认、严重告警统计 |
| GET | `/incidents` | 跨来源事故列表 |
| GET | `/incidents/{id}` | 事故详情 |
| GET | `/incidents/{id}/events` | 时间线 |
| POST | `/incidents/{id}/ack` | 确认 |
| POST | `/incidents/{id}/unack` | 取消确认 |
| POST | `/incidents/{id}/resolve` | 管理员手动关闭 |
| GET / POST | `/sources` | 来源列表、创建 |
| GET / PUT | `/sources/{id}` | 来源配置 |
| POST | `/sources/{id}/disable` | 停用来源 |
| GET / POST | `/sources/{id}/keys` | 密钥列表、创建 |
| POST | `/keys/{id}/rotate` | 轮换 |
| POST | `/keys/{id}/revoke` | 撤销 |
| GET / POST | `/silences` | 静默列表、创建 |
| DELETE | `/silences/{id}` | 取消静默 |
| GET / POST | `/channels` | 渠道列表、创建 |
| GET / PUT | `/channels/{id}` | 渠道配置 |
| POST | `/channels/{id}/test` | 发送测试消息 |
| GET / POST | `/routes` | 通知路由 |
| GET / PUT | `/routes/{id}` | 路由配置 |
| POST | `/routes/preview` | 预览通知决策 |
| GET | `/deliveries` | 投递记录 |
| GET | `/deliveries/{id}` | 投递详情和尝试历史 |
| POST | `/deliveries/{id}/retry` | 重投死信 |
| GET / PUT | `/settings` | 告警及通知全局配置 |
| GET | `/health` | 告警子系统健康状态 |
| GET | `/audit` | 管理操作审计 |

第一阶段建议采用现有 CORS 已允许的 `PUT` 和 `POST`，避免为新接口额外扩大方法范围。

### 15.2 来源创建

```json
{
  "slug": "backup-service",
  "displayName": "备份服务",
  "description": "统一接收备份任务状态",
  "enabled": true,
  "defaultNotify": false,
  "maxSeverity": "critical",
  "allowedServices": ["backup"],
  "allowedEnvironments": ["production"],
  "allowedRouteTags": ["operations"],
  "limits": {
    "eventsPerMinute": 120,
    "maxActiveIncidents": 100
  }
}
```

### 15.3 密钥管理

创建新密钥：

```json
{
  "name": "生产备份任务",
  "scopes": [
    "alerts:write",
    "alerts:read",
    "notifications:request"
  ],
  "expiresAt": "2027-12-27T00:00:00.000Z"
}
```

密钥明文只在创建或轮换成功时通过受保护的一次性响应交付。后续列表只返回名称、非秘密标识、权限、到期时间及使用状态。

### 15.4 路由预览

在不发送消息的情况下测试规则。

```json
{
  "sourceSlug": "backup-service",
  "service": "backup",
  "environment": "production",
  "severity": "critical",
  "notify": true,
  "event": "firing"
}
```

返回：

```json
{
  "decision": "queued",
  "matchedRoutes": ["operations"],
  "channels": [
    {
      "name": "运维消息",
      "provider": "webhook",
      "decision": "queued",
      "reason": null
    }
  ]
}
```

路由预览和实际投递复用同一个策略引擎。

---

## 16. 告警中心与跨平台 UI

### 16.1 信息架构

建议新增一级导航 **告警**。

```text
观澜
├── 概览
│   └── 活跃告警摘要
├── 设备
│   └── 设备详情
│       └── 相关告警
├── 告警
│   ├── 当前告警
│   ├── 历史告警
│   ├── 已确认
│   ├── 已静默
│   └── 告警详情
└── 设置
    └── 告警与通知
        ├── 通用设置
        ├── 接入来源
        ├── API 密钥
        ├── 通知渠道
        ├── 通知路由
        ├── 免打扰
        ├── 维护窗口
        └── 投递记录
```

### 16.2 告警主页面

```text
┌─────────────────────────────────────────────────────────────┐
│ 告警                          搜索告警     筛选     刷新   │
│                                                             │
│   活跃 12      严重 3      未确认 7      已静默 2           │
│                                                             │
│   当前告警     历史记录     静默与维护                      │
│                                                             │
│   严重程度     来源     服务     环境     设备     确认状态 │
│ ─────────────────────────────────────────────────────────── │
│   严重   生产环境每日备份失败                   12 分钟前   │
│          备份服务 · production · 持续 32 分钟               │
│          已触发 3 次 · 已通知                    确认  ⋮    │
│                                                             │
│   错误   数据同步连接中断                       26 分钟前   │
│          文件同步 · production · 已确认                     │
│          已触发 8 次 · 重复提醒已停止                  ⋮    │
│                                                             │
│   警告   任务队列积压                           40 分钟前   │
│          调度服务 · 只记录                                  │
└─────────────────────────────────────────────────────────────┘
```

交互要求：

- 默认显示尚未恢复的事故。
- 首次进入优先呈现严重、未确认事故。
- 使用文字、图标和状态色共同表达严重程度。
- 清晰区分已确认、已静默、只记录、已通知、通知失败。
- 列表增长后支持稳定分页。
- 新事故到达时避免强制打断当前阅读位置。
- 即使没有任何接入设备，告警中心也可以正常使用。

### 16.3 告警详情

包含：

1. 标题、严重程度、当前状态。
2. 来源、服务、环境和关联设备。
3. 首次触发、最近更新、持续时间和触发次数。
4. 故障描述。
5. Labels 与 Annotations。
6. Runbook、监控面板和日志链接。
7. 确认、静默和手动关闭操作。
8. 事件时间线。
9. 通知决策、渠道及投递记录。
10. 过期时间和当前通知意愿。

桌面优先使用双栏或详情面板，移动端使用独立详情页面或符合现有模式的 Sheet。

### 16.4 M3E 设计约束

复用：

```text
packages/console-ui/src/m3e/
packages/console-ui/src/workspace/m3.tsx
packages/console-ui/src/workspace/workspace.tokens.css
packages/console-ui/src/workspace/workspace.m3e.css
```

建议：

- 使用现有 Surface、Card、Chip、Dialog、Sheet 和按钮规范。
- 通过现有 Token 扩展必要的语义颜色。
- 避免将整页渲染成大面积红色。
- 严重程度变化保留可访问的文字描述。
- 支持深色模式、键盘操作、屏幕阅读器和缩放。
- 在移动端保证确认和静默操作易触达。
- 危险操作使用明确作用范围的确认对话框。

### 16.5 Workspace 接入点

新增路由：

```text
#alerts
#alerts/{incidentId}
#settings/alerts
```

预计修改：

```text
packages/console-ui/src/workspace/routes.ts
packages/console-ui/src/workspace/WorkspacePages.tsx
packages/console-ui/src/workspace/LazyPages.tsx
packages/console-ui/src/workspace/shell/PrimaryNavigation.tsx
packages/console-ui/src/workspace/shell/CommandPalette.tsx
packages/console-ui/src/workspace/pages/OverviewPage.tsx
packages/console-ui/src/workspace/pages/DeviceDetailsPage.tsx
packages/console-ui/src/workspace/pages/SettingsPage.tsx
packages/console-ui/src/workspace/touch/AdaptiveWorkspace.tsx
```

建议新增页面目录：

```text
packages/console-ui/src/workspace/pages/alerts/
├── AlertsPage.tsx
├── AlertDetailPage.tsx
├── AlertSummary.tsx
├── AlertFilters.tsx
├── AlertTimeline.tsx
├── AlertActions.tsx
├── AlertDeliveryStatus.tsx
├── AlertSettingsPage.tsx
├── AlertSourcesSettings.tsx
├── NotificationChannelsSettings.tsx
├── NotificationRoutesSettings.tsx
└── alerts.css
```

现有 `workspace/health.ts` 的设备健康判定继续保留。外部事故和本地设备健康提示在 UI 上分别标明来源，防止重复计数。

---

## 17. 共享契约与实时更新

### 17.1 共享类型

建议新增：

```text
packages/shared/src/alerts.ts
```

通过 `packages/shared/src/index.ts` 导出：

```text
AlertSeverity
AlertStatus
AlertEventAction
AlertIncidentSummary
AlertIncidentDetail
AlertTimelineEvent
AlertNotificationDecision
AlertDeliveryStatus
AlertSourceSummary
AlertCapabilities
AlertQuery
AlertSummaryResponse
AlertRealtimeEvent
ConsoleAlertsPort
```

保持告警数据独立，不把完整事故列表强制塞进每次 `ConsoleSnapshot`。

### 17.2 Console Adapter

新增可选能力：

```typescript
interface ConsoleAlertsPort {
  getCapabilities(): Promise<AlertCapabilities>

  getSummary(): Promise<AlertSummaryResponse>

  listIncidents(
    query: AlertQuery
  ): Promise<CursorPage<IncidentSummary>>

  getIncident(
    incidentId: string
  ): Promise<IncidentDetail>

  getTimeline(
    incidentId: string,
    cursor?: string
  ): Promise<CursorPage<AlertTimelineEvent>>

  acknowledge(
    incidentId: string,
    request: AcknowledgeRequest
  ): Promise<IncidentDetail>

  silence(
    incidentId: string,
    request: SilenceRequest
  ): Promise<SilenceResponse>

  subscribe?(
    listener: (event: AlertRealtimeEvent) => void
  ): () => void
}
```

在 `ConsoleAdapter` 和 `DesktopRendererBridge` 中增加：

```typescript
readonly alerts?: ConsoleAlertsPort
```

来源密钥和渠道秘密管理建议使用独立的管理 Port，第一阶段只向 Web 开放。

### 17.3 Socket.IO

新增：

```text
alert:changed
```

示例：

```json
{
  "schemaVersion": 1,
  "incidentId": "22222222-2222-4222-8222-222222222222",
  "revision": 8,
  "change": "updated",
  "changedAt": "2026-12-27T02:15:00.000Z"
}
```

设计要求：

- 事务提交后才发送。
- 只发送最小失效信息。
- 不广播告警描述、凭据及完整业务标签。
- 客户端通过已认证 REST 请求重新读取数据。
- 事件重复或顺序混乱时使用版本号过滤。
- 页面不可见、断线或恢复网络时支持重新同步。
- 大量变更时合并刷新请求。
- Session 到期后停止接收。
- 后续引入用户权限时使用按权限划分的 Socket.IO Room。

原始 Agent WebSocket 协议、`LIVE_HUB_REVISION` 和 `LiveTopic` 无需修改。

### 17.4 Web

主要接入点：

```text
apps/web/src/lib/api.ts
apps/web/src/lib/console-adapter.ts
apps/web/src/service-worker.mjs
```

- 继续使用 Cookie Session。
- `/api/admin/alerts/...` 请求使用 `no-store`。
- 扩展现有可见性、Session 和订阅者控制的 Socket.IO 逻辑。
- 不将 API 密钥、渠道秘密和完整告警详情写入 PWA 离线缓存。
- 登录切换和退出时清理告警内存状态。
- 对旧 Hub 的 404 能力发现响应进行兼容降级。

### 17.5 Desktop

主要接入点：

```text
apps/desktop/src/main/hub-client.ts
apps/desktop/src/main/ipc.ts
apps/desktop/src/ipc-contract.ts
apps/desktop/src/preload/index.ts
apps/desktop/src/renderer/services/consoleAdapter.ts
```

要求：

- 主进程负责 Session 和 Hub 请求。
- 通过类型化 IPC 暴露受限告警操作。
- Renderer 不直接接触 Hub Cookie 和接入密钥。
- 复用现有可见性轮询及宿主桥接方式。
- 首期支持查看、确认、静默和打开详情。
- 原生桌面系统通知作为后续可选渠道，避免出现多端重复通知。

### 17.6 iOS

主要接入点：

```text
ios/DeviceStateConsole/Hub/HubClient.swift
ios/DeviceStateConsole/Hub/HubReads.swift
ios/DeviceStateConsole/App/Workspace.swift
ios/DeviceStateConsole/App/WorkspaceLayout.swift
ios/DeviceStateConsole/Features/Settings/
```

建议新增：

```text
Features/Alerts/
Hub/AlertModels.swift
Hub/AlertReads.swift
Hub/AlertWrites.swift
```

分阶段：

1. 集成告警列表、详情及 Attention 服务事故区。
2. 新增确认与静默操作。
3. 添加通知偏好和 APNs 注册。

保留现有 `App/SystemTasks.swift` 的本地定时提醒，避免将本地提醒错误计入 Hub 通知历史。

### 17.7 Android

主要接入点：

```text
android/app/src/main/java/com/dsc/android/data.kt
android/app/src/main/java/com/dsc/android/MainViewModel.kt
android/app/src/main/java/com/dsc/android/attention.kt
android/app/src/main/java/com/dsc/android/ui/shell/GuanlanApp.kt
android/app/src/main/java/com/dsc/android/ui/screens/AttentionScreen.kt
```

新增建议：

```text
alerts/AlertModels.kt
alerts/AlertRepository.kt
ui/screens/AlertsScreen.kt
ui/screens/AlertDetailScreen.kt
```

- 通过现有 Retrofit 和 Session Cookie 访问控制台告警接口。
- 将外部事故和本地设备异常分区展示。
- 在 ViewModel 中处理版本、刷新和网络异常。
- 后续原生通知支持用户授权、渠道偏好、设备注销和深链接。

---

## 18. 安全设计

### 18.1 权限边界

必须区分以下凭据：

| 凭据 | 可访问范围 |
|---|---|
| `ACCESS_KEY` | 现有登录及 Agent 入口 |
| `dsc_session` | 控制台及授权管理接口 |
| Agent 实时设备凭据 | 对应设备实时连接 |
| Alert Ingest Key | 对应来源及 Scope |
| Channel Secret | 指定通知渠道 |

外部告警接口拒绝将 `ACCESS_KEY`、控制台 Session 或 Agent 设备凭据作为接入授权。

### 18.2 接入密钥

建议：

- 使用标准安全随机数生成器产生至少 256 位随机秘密。
- 使用非秘密 `keyId` 定位记录。
- 只保存 HMAC-SHA256 验证摘要。
- 摘要使用独立服务器密钥及版本号。
- 使用固定长度摘要和现有常量时间比较工具。
- 对不存在的密钥执行等价的验证流程并返回统一错误。
- 默认不缓存长期有效认证结果。
- 撤销和停用在后续请求立即生效。
- 定期稀疏更新 `lastUsedAt`，避免每次接入产生额外写放大。

建议新增独立服务器配置：

```text
DSC_ALERT_KEY_PEPPER
DSC_NOTIFICATION_ENCRYPTION_KEY
```

两种用途分别管理，不与 `ACCESS_KEY` 或 `SESSION_SECRET` 共用。

### 18.3 密钥轮换

1. 创建具有相同或更小权限的新密钥。
2. 保留旧密钥的短期重叠有效期。
3. 调用方切换新密钥。
4. 通过最近使用时间观察切换情况。
5. 撤销旧密钥。

轮换不改变 `sourceId`，既有事故及幂等记录继续有效。

### 18.4 管理接口保护

当前 `requireAuth` 表明用户持有有效控制台 Session，现有架构尚未提供独立的用户角色体系。

第一阶段建议：

- 查看、确认、静默使用有效 Session。
- 密钥创建、撤销、渠道变更及通知总开关要求额外的近期认证。
- 所有 Cookie 认证的变更请求增加 CSRF 防护。
- 浏览器端校验允许的 Origin 和 CSRF Token。
- Desktop 和原生客户端通过已认证会话获取对应的 CSRF 凭据。
- 管理操作保留审计记录。
- 明确当前所有持有共享控制台凭据的人仍属于同一管理信任域。

安全设计参考 [OWASP REST Security](https://cheatsheetseries.owasp.org/cheatsheets/REST_Security_Cheat_Sheet.html) 和 [OWASP CSRF Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)。

### 18.5 Webhook SSRF 防护

Webhook 是本功能最重要的新增网络安全边界。

第一阶段建议默认只支持受控的公网 HTTPS 出站目标。

必须满足：

- 调用方不能在告警请求中直接指定投递 URL。
- Webhook URL 只能由受保护的管理接口配置。
- 禁止 URL 用户名及密码。
- 默认只允许 HTTPS 和标准端口。
- 禁止回环、链路本地、私有、保留和其他非公网地址。
- 同时检查 IPv4、IPv6 和地址映射形式。
- 检查 DNS 解析出的全部候选地址。
- 每次投递和重试重新验证目标。
- 实际连接绑定已验证的目标地址，并保留正确的 TLS 主机名校验。
- 禁止自动重定向。
- 限制响应体、连接时间、总耗时和并发。
- 禁止任意代理配置和任意请求头透传。
- 不信任渠道错误响应内容。

内网 Webhook 对自托管用户具有实际价值，建议第二阶段提供管理员明确配置的主机与端口白名单，并配置独立的出站网络约束。

相关安全依据见 [OWASP SSRF Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)。

### 18.6 通知秘密存储

- 渠道凭据使用带认证的标准加密方案保存。
- 加密主密钥来自受控环境配置。
- 数据库存储密文、密钥版本及必要随机参数。
- 管理列表只返回 `configured:true` 等状态。
- 修改非秘密配置时保留既有秘密。
- 通知发送前按需在服务端解密。
- Outbox 消息快照不包含渠道秘密。
- 缺少加密配置时禁止启用需要秘密的通知渠道。

### 18.7 内容安全

所有外部内容均视为不可信输入：

- 标题、描述和注释按纯文本展示。
- 禁止直接渲染外部 HTML。
- 未来支持 Markdown 时使用严格安全子集。
- 外部链接只允许受支持的安全协议。
- UI 不主动下载或解析调用方提供的链接内容。
- 防止模板注入、邮件头注入和无意触发群体提及。
- 限制字符串长度、对象层级及 Map 数量。

### 18.8 日志安全

必须从日志中移除：

```text
Authorization
Cookie
Set-Cookie
API Key 明文
通知渠道密钥
Webhook 完整 URL
原始请求正文
完整第三方响应
敏感业务标签
用户个人信息
```

检查 Fastify 全局日志、请求错误序列化、代理日志及通知 Provider 错误路径。

建议使用结构化错误分类、内部对象 ID 和请求追踪 ID。参考 [OWASP Logging Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html)。

---

## 19. 可观测性与运维

### 19.1 建议指标

```text
guanlan_alert_ingest_total
guanlan_alert_ingest_rejected_total
guanlan_alert_ingest_duration_ms
guanlan_alert_idempotent_replay_total
guanlan_alert_deduplicated_total
guanlan_alert_active
guanlan_alert_expired_total
guanlan_alert_acknowledged_total
guanlan_alert_silenced_total

guanlan_notification_decisions_total
guanlan_notification_outbox_pending
guanlan_notification_outbox_oldest_seconds
guanlan_notification_delivery_total
guanlan_notification_delivery_duration_ms
guanlan_notification_retry_total
guanlan_notification_dead_total

guanlan_alert_storage_errors_total
guanlan_alert_rate_limit_total
guanlan_alert_redis_degraded
guanlan_alert_worker_last_success_seconds
```

指标维度仅使用低基数分类，例如严重程度、操作类型、Provider、结果和错误类别。

禁止将 `incidentId`、设备 ID、完整来源名称、URL 和业务标签直接作为不受限的指标维度。

### 19.2 健康状态

新增告警子系统健康接口：

```json
{
  "status": "degraded",
  "ingestion": "ready",
  "storage": "ready",
  "rateLimiter": "local_fallback",
  "notificationWorker": "ready",
  "outbox": {
    "pending": 12,
    "dead": 1,
    "oldestPendingSeconds": 45
  },
  "lastExpiryScanAt": "2026-12-27T02:30:00.000Z"
}
```

规则：

- 功能关闭时不影响现有 Hub readiness。
- 渠道不可达不会使设备监控服务整体失效。
- 告警存储不可用时告警写入返回 503。
- Redis 降级在控制台明确展示。
- Worker 停滞和死信积压提供可见告警。
- 对外现有 `/api/health/...` 不暴露内部投递详情。

### 19.3 数据保留

建议初始值：

| 数据 | 默认保留 |
|---|---:|
| 活跃事故 | 至结束 |
| 已结束事故 | 180 天 |
| 普通时间线事件 | 90 天 |
| 心跳明细 | 7 天 |
| 投递尝试记录 | 30 天 |
| 已完成 Outbox | 30 天 |
| 死信记录 | 90 天 |
| 幂等回执 | 7 天 |
| 审计记录 | 180 天 |

清理要求：

- 分批执行，每批限制行数。
- 不清理活跃事故的必要状态。
- 不清理待投递和租约中的任务。
- 清理前检查关联依赖。
- 心跳历史可按时间窗口压缩，但需要保留时间范围和计数。
- 保留策略可配置。

### 19.4 初始性能验收目标

以下为设计目标，尚未经过实测：

| 指标 | 初始目标 |
|---|---|
| 单事件接入延迟 | P95 ≤ 150 ms |
| 100 条批量接入 | P95 ≤ 2 s |
| 普通告警列表 | P95 ≤ 300 ms |
| 无免打扰的首次投递启动 | P95 ≤ 5 s |
| TTL 到期扫描误差 | 常态 ≤ 30 s |
| 重复请求副作用 | 0 |
| 多并发重复触发创建多个活跃事故 | 0 |
| 第三方通知故障造成接入丢失 | 0 |

必须同时测量告警接入对既有 Agent 指标上报和历史查询的影响。

---

## 20. 服务端代码组织

建议保留 `routes.ts` 当前主要职责，新增独立领域目录。

```text
apps/server/src/
├── alerts/
│   ├── routes.ts
│   ├── admin-routes.ts
│   ├── schemas.ts
│   ├── auth.ts
│   ├── errors.ts
│   ├── fingerprint.ts
│   ├── idempotency.ts
│   ├── rate-limit.ts
│   ├── lifecycle.ts
│   ├── service.ts
│   ├── queries.ts
│   ├── silences.ts
│   ├── expiry-worker.ts
│   ├── retention-worker.ts
│   ├── realtime.ts
│   └── types.ts
│
├── notifications/
│   ├── types.ts
│   ├── policy.ts
│   ├── routing.ts
│   ├── quiet-hours.ts
│   ├── cooldown.ts
│   ├── templates.ts
│   ├── outbox.ts
│   ├── worker.ts
│   ├── secrets.ts
│   ├── outbound-policy.ts
│   └── providers/
│       ├── webhook.ts
│       ├── telegram.ts
│       ├── bark.ts
│       ├── ntfy.ts
│       └── smtp.ts
│
├── repositories/
│   ├── alerts.ts
│   ├── alerts-mysql.ts
│   ├── alerts-local.ts
│   ├── alerts-schema.ts
│   └── notifications.ts
│
└── storage/
    └── redis-alert-rate-limit.ts
```

### 20.1 Repository 接口

```typescript
interface AlertRepository {
  init(): Promise<void>

  transaction<T>(
    operation: (tx: AlertTransaction) => Promise<T>
  ): Promise<T>

  getIncident(
    scope: AlertReadScope,
    incidentId: string
  ): Promise<IncidentDetail | null>

  listIncidents(
    scope: AlertReadScope,
    query: AlertQuery
  ): Promise<CursorPage<IncidentSummary>>

  getTimeline(
    scope: AlertReadScope,
    incidentId: string,
    cursor?: string
  ): Promise<CursorPage<AlertTimelineEvent>>

  claimDeliveries(
    options: ClaimDeliveryOptions
  ): Promise<ClaimedDelivery[]>

  checkReadiness(): Promise<void>
}
```

事务上下文必须覆盖身份锁、事故、事件、幂等和 Outbox，避免上层业务调用多个独立 Repository 后产生部分提交。

### 20.2 现有模块接入

| 文件 | 建议改动 |
|---|---|
| `index.ts` | 初始化告警模块、Worker、Socket.IO、关闭流程 |
| `config.ts` | 功能开关、限额、凭据及 Worker 配置 |
| `types.ts` | 引入可选领域依赖 |
| `routes.ts` | 保留现有控制台认证兼容性 |
| `auth.ts` | 复用安全比较，不扩大现有凭据权限 |
| `lifecycle.ts` | 复用非重叠任务工具 |
| `http-compression.ts` | 保证告警请求体在解压前受限 |
| `repositories/devices.ts` | 设备关联更新和删除语义 |
| `repositories/local.ts` | 本地设备关联协调 |
| `storage/mysql.ts` | 复用现有连接池 |
| `storage/store-metadata.ts` | 保持实例及写锁约束 |
| `packages/shared/src/index.ts` | 导出新契约 |

避免将告警写入接入已有的 `MysqlHistoryWriteBatcher`。该组件针对时间序列批量写入，告警需要事务提交后的精确回执和多表一致性。

### 20.3 生命周期接入顺序

启动：

```text
加载配置
→ 初始化原有存储
→ 校验实例归属及写锁
→ 初始化告警 Schema
→ 初始化来源与通知 Repository
→ 注册告警路由
→ 启动 HTTP 服务
→ 启动过期、投递、保留任务
```

关闭：

```text
标记停止接收新任务
→ 停止 Worker 新领取
→ 清理定时器
→ 等待 HTTP 在途请求
→ 有界等待投递任务
→ 未完成任务释放或等待租约到期
→ 关闭告警 Repository
→ 释放写锁及数据库连接
```

---

## 21. 配置与迁移方案

### 21.1 建议配置项

| 配置项 | 默认值或要求 |
|---|---|
| `DSC_ALERTS_ENABLED` | false |
| `DSC_ALERT_INGEST_ENABLED` | false |
| `DSC_NOTIFICATIONS_ENABLED` | false |
| `DSC_ALERT_REQUIRE_HTTPS` | true |
| `DSC_ALERT_KEY_PEPPER` | 启用接入时必须配置 |
| `DSC_NOTIFICATION_ENCRYPTION_KEY` | 配置敏感渠道时必须提供 |
| `DSC_ALERT_MAX_EVENT_BYTES` | 32768 |
| `DSC_ALERT_MAX_BATCH_BYTES` | 524288 |
| `DSC_ALERT_BATCH_MAX_ITEMS` | 100 |
| `DSC_ALERT_IDEMPOTENCY_TTL_SECONDS` | 604800 |
| `DSC_ALERT_EXPIRY_SCAN_SECONDS` | 15 |
| `DSC_NOTIFICATION_WORKER_CONCURRENCY` | 4 |
| `DSC_NOTIFICATION_WORKER_POLL_MS` | 2000 |
| `DSC_NOTIFICATION_MAX_ATTEMPTS` | 6 |
| `DSC_NOTIFICATION_HTTP_TIMEOUT_MS` | 10000 |
| `DSC_NOTIFICATION_ALLOW_PRIVATE_TARGETS` | false |

需要主密钥的配置只通过受控环境注入。

数据库中的管理员策略不得重新启用已被环境总开关禁用的功能。

### 21.2 数据库迁移

建议增加独立的告警 Schema 版本记录，例如：

```text
hub_meta.alerts_schema_version
```

迁移原则：

1. 告警功能首次启用时执行结构检查。
2. 新增独立表和必要索引。
3. 保持已有设备表、历史表和记录兼容。
4. 每一步迁移可重复执行。
5. MySQL DDL 迁移失败后允许下次安全续跑。
6. 迁移完成并检查通过后才更新告警 Schema 版本。
7. 不修改既有 `schema_version` 的含义。
8. 关闭功能时不删除表。
9. 旧版本 Hub 可以忽略新增表。
10. 不将 Redis 清空作为任何迁移步骤。

### 21.3 客户端兼容

| 客户端 | Hub | 预期行为 |
|---|---|---|
| 旧版 | 新版 | 原有功能保持兼容 |
| 新版 | 旧版 | 隐藏告警入口或提示升级 |
| 新版 | 新版，功能关闭 | 不展示不可用操作 |
| 新版 | 新版，通知关闭 | 告警正常使用，显示通知关闭 |
| 新版 | 新版，Redis 降级 | 保留核心查询和接入能力 |

建议通过独立 capabilities 入口发现功能，避免只依赖产品版本号。

### 21.4 灰度启用

建议按以下顺序实施：

1. 仅部署包含新代码但功能关闭的版本。
2. 在隔离测试环境启用存储和告警中心。
3. 创建只记录来源。
4. 验证单条、批量、幂等、恢复及过期。
5. 接入模拟 Webhook 接收器。
6. 验证通知路由和故障重试。
7. 小范围启用真实通知来源。
8. 观察投递、延迟、数据库压力和告警数量。
9. 逐步开放更多来源。

生产部署与发布需要独立授权，本方案不执行部署。

### 21.5 回滚

| 故障 | 处理方法 |
|---|---|
| 通知异常或消息风暴 | 关闭 `DSC_NOTIFICATIONS_ENABLED` |
| 接入流量异常 | 停用来源或关闭接入开关 |
| 发现密钥泄漏 | 撤销对应密钥并检查审计记录 |
| Worker 异常 | 停止领取，保留 Outbox |
| 告警功能整体异常 | 关闭 `DSC_ALERTS_ENABLED` |
| 版本回退 | 使用上一验证通过的固定版本 |

关闭通知后，待发送任务进入暂停或取消状态。重新开启前重新评估任务时效，避免历史积压一次性发送。

数据库表保留，回滚不执行 Drop 或清空历史。

---

## 22. 分阶段实施计划

各 PR 应按照仓库既有分支、独立 worktree、PR 和 CI 流程执行。

### Phase 0 · 契约确认

#### PR 1 — 告警领域契约与 API 文档

预计涉及：

```text
packages/shared/src/alerts.ts
packages/shared/src/index.ts
docs/alerts/
apps/server/src/hub-contract-fixtures.ts
```

交付内容：

- 告警领域类型。
- 完整 OpenAPI 3.1 描述。
- 生命周期状态转换。
- 请求和响应样例。
- 指纹规范及测试向量。
- 跨端契约 Fixture。

验收条件：

- 现有客户端编译兼容。
- 新增契约均可独立校验。
- 错误模型一致。

### Phase 1A · 告警核心

#### PR 2 — MySQL 与 Local 存储基础

预计涉及：

```text
apps/server/src/repositories/alerts*.ts
apps/server/src/types.ts
apps/server/src/config.ts
apps/server/src/index.ts
```

交付内容：

- 告警数据表。
- 幂等迁移。
- 统一 Repository。
- 本地存储等价实现。
- 并发身份锁和事务测试。

#### PR 3 — 来源、密钥与认证

预计涉及：

```text
apps/server/src/alerts/auth.ts
apps/server/src/alerts/admin-routes.ts
apps/server/src/storage/redis-alert-rate-limit.ts
```

交付内容：

- 来源 CRUD。
- 独立凭据创建、轮换和撤销。
- Scope 与资源边界。
- 限流和安全审计。

#### PR 4 — 告警接入和查询

交付内容：

- 单条与批量事件接入。
- 指纹去重。
- 幂等回执。
- 生命周期操作。
- 列表、详情和事件查询。
- 乱序及并发处理。
- 自动过期。

此时 `notify:true` 在通知功能关闭时保留通知意愿，并返回 `globally_disabled`，不得声称已发送。

### Phase 1B · 通知能力

#### PR 5 — 通知策略、静默和持久化 Outbox

交付内容：

- 通知意愿继承。
- 通知路由。
- 确认与静默。
- 冷却和重复提醒。
- 免打扰和延迟。
- Outbox 事务。
- Worker 租约和重试。

先使用测试 Provider 验证行为。

#### PR 6 — 安全 Webhook 与投递管理

交付内容：

- HTTPS Webhook Provider。
- 目标地址安全校验。
- 渠道秘密加密。
- 消息签名。
- 渠道测试。
- 投递日志和死信。
- 路由预览。

验收后形成第一条端到端真实通知链路。

### Phase 1C · 集成告警中心

#### PR 7 — 共享告警中心与实时更新

预计涉及：

```text
packages/console-ui/src/
apps/web/src/lib/
apps/desktop/src/
apps/server/src/index.ts
```

交付内容：

- 一级导航。
- 告警摘要。
- 列表和详情。
- 事件时间线。
- 确认及静默。
- 关联设备告警。
- Socket.IO 变更提示。
- Desktop 类型化 IPC。

#### PR 8 — 来源和通知管理 UI

交付内容：

- 来源管理。
- 密钥管理。
- 渠道配置。
- 路由编辑和预览。
- 免打扰、维护窗口。
- 投递日志。
- 全局开关。
- 接入帮助、可复制示例和能力检测。

**PR 1–8 完成后形成推荐的首个完整交付版本。**

### Phase 2 · 通知与移动端扩展

#### PR 9 — Telegram、Bark 和 ntfy

- 按独立 Provider 实现。
- 复用安全策略、Outbox 和消息模板。
- 各渠道独立契约测试。

#### PR 10 — SMTP 邮件

- SMTP 安全连接。
- 标准邮件库。
- 收件人配置保护。
- 邮件模板。
- 注入防护。

#### PR 11 — iOS 与 Android 告警中心

- 原生 DTO。
- 告警列表、详情和时间线。
- Attention 整合。
- 确认及静默。
- 原生错误处理和兼容测试。

### Phase 3 · 高级能力

后续按需求评审：

- 原生 APNs / Android Push。
- Web Push。
- 多级升级通知。
- 告警分组与聚合摘要。
- 周期性维护窗口。
- Alertmanager 兼容接入。
- Grafana Webhook 适配。
- 服务心跳缺失检测。
- 设备指标阈值规则。
- 告警抑制依赖关系。
- 多管理员角色和细粒度控制台权限。

建议保留统一的内部事件模型，各类外部适配器只负责协议转换。

---

## 23. 自动化测试矩阵

### 23.1 领域与 API 测试

| 测试组 | 必测场景 |
|---|---|
| 请求 Schema | 缺字段、未知字段、非法 Unicode、超长输入 |
| 指纹 | 标签乱序、不同来源、设备大小写、显式指纹 |
| 幂等 | 相同请求、冲突请求、并发重复、提交后断线 |
| 生命周期 | 首次触发、重复、更新、恢复、再次触发 |
| 乱序 | 旧恢复事件、旧心跳、版本冲突、序号回退 |
| 批量 | 全成功、部分失败、重复 ID、同指纹顺序 |
| 过期 | 固定截止、租期刷新、重启补扫、并发恢复 |
| 确认 | 确认到期、取消确认、严重程度升级 |
| 静默 | 生效时间、重叠窗口、取消、权限边界 |
| 查询 | 游标分页、状态过滤、来源隔离 |
| 设备 | 不存在、无权限、重命名、删除及重新注册 |

### 23.2 存储测试

| 测试组 | 必测场景 |
|---|---|
| MySQL 初始化 | 空库、重复初始化、部分迁移恢复 |
| 事务 | 事件写入失败、Outbox 写入失败、完整回滚 |
| 并发 | 多请求同时首次触发、恢复与心跳竞争 |
| Local Store | 写入失败、重启恢复、文件损坏 |
| Redis | 实例隔离、限流原子性、断线降级 |
| Repository 一致性 | 同一 Fixture 在 MySQL 和 Local 下结果相同 |
| 保留 | 活跃事故保护、待发送任务保护、批量清理 |

### 23.3 通知测试

- 显式 `notify:false` 永不新增外发任务。
- 从允许通知切换到只记录后取消尚未发出的任务。
- 默认关闭的来源未经允许不发送通知。
- 普通密钥无法选择未授权渠道。
- 受限密钥无法绕过冷却。
- 维护窗口内不发送消息。
- 免打扰跨午夜、跨时区和夏令时正确。
- 多路由命中相同渠道只投递一次。
- 恢复前未发出首次通知时默认不发恢复。
- 事故已恢复时取消待发送的故障通知。
- 渠道超时、429、5xx 和永久失败被正确分类。
- Worker 在领取后崩溃可恢复。
- Worker 在渠道成功后写回失败时保持稳定投递 ID。
- 过期租约持有者无法覆盖新 Worker 的结果。
- 渠道修改、停用和全局开关立即影响尚未执行任务。

### 23.4 安全测试

- 控制台 Session 无法冒充来源密钥。
- Agent 凭据无法接入外部告警。
- 来源 A 无法查询、确认或恢复来源 B 的事故。
- 被撤销或到期的密钥立即失效。
- 身份验证失败响应不泄露来源存在性。
- 未授权设备与不存在设备的错误信息一致。
- Cookie 变更接口验证 CSRF。
- Webhook 地址策略覆盖非公网地址、DNS 变化及重定向。
- 告警标题和注释中的 HTML 被安全展示。
- 日志、错误响应、缓存和审计中不出现敏感凭据。
- 请求体安全上限在解析和解压前生效。

### 23.5 客户端测试

- 新客户端连接旧 Hub。
- 新 Hub 关闭告警功能。
- 零设备环境进入告警中心。
- Socket.IO 重连补同步。
- 重复事件及乱序事件处理。
- Web 用户退出后清空数据。
- Desktop Renderer 无法获取认证秘密。
- 深色、浅色、窄屏、触屏、键盘操作。
- iOS 和 Android 忽略未来新增的可选字段。
- 未知严重程度和事件类型具有安全后备展示。

### 23.6 仓库验证命令

未来实现阶段应真实执行现有验证：

```bash
pnpm lint
pnpm typecheck
pnpm verify:version
pnpm check:release-notes-layout

pnpm check:desktop-ui-boundaries
pnpm check:web-ui-boundary
pnpm check:adapter-contracts

pnpm test:adapter-contracts
pnpm test:ui-helpers
pnpm test:workspace-contracts
pnpm test:renderer-security
pnpm test:hub-connection
pnpm test:electron-visual
pnpm test:window-material

pnpm --filter @dsc/server test
pnpm --filter @dsc/server test:mysql-queries
pnpm --filter @dsc/server test:redis-contracts
```

计划新增测试入口：

```bash
pnpm --filter @dsc/server test:alerts
pnpm --filter @dsc/server test:alerts-mysql
pnpm --filter @dsc/server test:alerts-redis
pnpm --filter @dsc/server test:notifications
pnpm test:alert-contracts
```

现有 `apps/server/package.json` 使用显式测试文件清单，需要同步注册新增测试。

CI 接入：

- `.github/workflows/ci.yml`
- `.github/workflows/server-query-regression.yml`
- `.github/workflows/ios.yml`
- 现有 Android 验证任务。

完整 `pnpm build`、真实 MySQL/Redis 集成测试、Electron 视觉回归、原生客户端构建均按仓库规范安排在 CI。

测试使用独立、临时的测试服务和模拟通知接收器，禁止依赖生产服务及生产数据库。

---

## 24. 首版验收标准

第一阶段应至少满足以下条件：

- [ ] 管理员可以创建并停用接入来源。
- [ ] 管理员可以生成、轮换、撤销独立来源密钥。
- [ ] 外部程序无需持有观澜控制台访问密钥。
- [ ] 外部程序可以单条和批量提交告警。
- [ ] 告警可以独立存在，也可以关联设备。
- [ ] 同一故障反复触发只产生一个活跃事故。
- [ ] 网络重试不会重复增加触发次数或发送通知。
- [ ] 支持更新、心跳、恢复、确认及静默。
- [ ] 支持固定时间和心跳租期过期。
- [ ] 调用方可以显式选择是否通知。
- [ ] `notify:false` 得到严格执行。
- [ ] 未配置通知渠道时告警仍能正常接入。
- [ ] 通知支持路由、冷却、免打扰及失败重试。
- [ ] 至少提供安全的通用 Webhook 渠道。
- [ ] 服务重启后未完成投递不会丢失。
- [ ] 外部来源可以查询自身告警及脱敏通知状态。
- [ ] 不同来源的数据和权限严格隔离。
- [ ] Web 和 Desktop 可以查看并处理告警。
- [ ] 原有设备上报、实时采集及历史查询保持兼容。
- [ ] MySQL 与本地模式通过相同的领域契约测试。
- [ ] 可以独立关闭通知、接入或整个告警功能。
- [ ] 提供完整接入文档、Schema 和调用样例。
- [ ] 安全测试、回归测试及 CI 通过。

---

## 25. 待确认的产品决策

以下事项直接影响首版交付范围和行为，建议编码前确认。

| 编号 | 决策 | 推荐方案 |
|---|---|---|
| D01 | API 路径 | `/api/alerts/v1` |
| D02 | 告警入口 | 一级导航“告警” |
| D03 | 默认通知行为 | 默认只记录，调用方可请求通知 |
| D04 | 通知选择方式 | `notify` + `notifyOn` + `routeTags` |
| D05 | 恢复通知 | 默认仅向实际发出过故障通知的渠道发送 |
| D06 | TTL 到期 | 默认标记 `expired` |
| D07 | 来源确认和静默 | 支持，通过独立 Scope 授权 |
| D08 | 首版渠道 | 通用 Webhook |
| D09 | 内网 Webhook | 首版关闭，后续提供明确白名单 |
| D10 | 首版移动端 | 契约预留，原生告警中心随后接入 |
| D11 | 严重程度 | 五级 |
| D12 | 重复提醒 | 默认关闭，可配置 |
| D13 | 冷却时间 | 默认 15 分钟 |
| D14 | 告警默认保留 | 已结束事故 180 天，普通事件 90 天 |
| D15 | 通知管理 | 首版 Web 完整管理，Desktop 支持事故处理 |
| D16 | 管理员身份 | 复用现有 Session，敏感操作近期重新认证 |
| D17 | 兼容第三方平台 | 首版提供标准 REST，后续增加协议适配 |
| D18 | 设备阈值规则 | 后续作为独立内部告警来源 |

### 推荐首版范围

**告警接入、告警中心、统一通知管道三者一起交付。**

重点保证：

1. 外部程序能够方便、安全地接入。
2. 调用方可以自主选择只记录或请求通知。
3. 用户可以在观澜中统一查看、追踪和处理故障。
4. 通知具有可靠投递、去重、权限和节流保护。
5. 后续接入其他通知渠道时无需重新设计告警 API。
