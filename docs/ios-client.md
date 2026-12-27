# 观澜 iPhone 与 iPad 客户端

观澜 iOS 使用现有中枢 API 读取设备信息。连接启用[告警中心](external-alerts.md)的新中枢时，可在「关注」中确认、撤销确认或静默事故一小时。它不会上报手机数据，也不会改动设备、分组或采集设置。管理操作仍可在网页控制台完成。

## 连接和查看

- 输入一个由系统信任证书保护的 HTTPS 中枢地址。保留端口和反向代理路径前缀，例如 `https://hub.example.org:8443/monitor`。使用局域网时允许本地网络访问。遇到重定向，请直接输入最终地址。
- 访问密钥仅用于登录。可选择在本机钥匙串记住会话。锁屏后默认无法读取会话，允许锁屏访问和后台检查是两个独立选项。换中枢前先退出。退出会清除本机会话、缓存、偏好、提醒和共享文件。中枢的退出接口清除客户端 Cookie，无法撤销已被复制的会话。
- 在概览点进「关注」，选择原因可直接查看对应指标。离线设备只计一次，旧读数不会重复产生资源告警。历史图可比较最多三个来源，也可逐条读取数值。流量日历固定使用 UTC+8，周一为每周第一天。
- 实时指标、进程和 Docker 需要代理支持。只在可见的前台面板查询。暂停或切换会话后，容器速率需重新采样两次。后台检查由系统调度，每日提醒是本地定时提醒。此版本没有远程推送或实时活动。
- 窄窗口使用三个标签，宽窗口使用原生分栏。不同窗口各自保留搜索、设备、图表和时间范围。按 [Apple 材质指南](https://developer.apple.com/design/human-interface-guidelines/materials)，导航、工具栏和控件交给系统呈现 Liquid Glass，列表、图表和数据区使用标准内容样式。采用 SDK 27，最低部署版本为 iOS / iPadOS 17。

## 从源代码安装

在装有 Xcode 27.2 的 Mac 上，从仓库根目录执行以下命令。准备脚本从仓库的 `VERSION` 和品牌图标生成本地资源。拉取新版本后重新执行。

```sh
python3 ios/scripts/prepare.py
python3 ios/scripts/verify.py
open ios/DeviceStateConsole.xcodeproj
```

在 Xcode 登录个人 Apple 账户，选用 Personal Team 和自动签名。在忽略提交的 `ios/Config/Local.xcconfig` 设置自己可注册的唯一标识和团队，例如下列占位值。不要提交签名材料。

```xcconfig
GUANLAN_BUNDLE = org.example.unique.guanlan
DEVELOPMENT_TEAM = YOURTEAMID
GUANLAN_GROUP = group.$(GUANLAN_BUNDLE)
```

1. 优先选择 **DeviceStateConsole**，在连接的设备上运行。主应用和后缀为 `.widgets` 的扩展必须由同一团队签名。两边的描述文件、签名授权和处理后的 `GuanlanAppGroup` 值都要允许同一个组。
2. 如果团队或签名工具无法提供 App Groups 或嵌入扩展，选择 **GuanlanAppOnly**。该目标不请求共享组，也不嵌入扩展。两个目标默认共用应用标识，切换前清除共享数据并退出，以免覆盖安装时遗留快照。
3. [Apple 个人团队说明](https://developer.apple.com/support/compare-memberships/)列出的描述文件有效期为七天。到期前用相同团队和标识重新签名安装，检查钥匙串、扩展和共享组。具体权限以 [Apple 能力表](https://developer.apple.com/help/account/reference/supported-capabilities-ios)和实际签名为准。

## 未签名 IPA

GitHub Actions 中的 **Native iOS and iPadOS** 在相关 PR 和手动触发时运行。参考计然的未签名归档流程，使用 Xcode 27.2，分别在 iPhone 和 iPad 模拟器上连接临时中枢。测试只允许明确指定的本机回环地址走 HTTP。工作流只在 Release 归档命令关闭签名，检查包内程序、版本、扩展、Intent 元数据及测试文件隔离。无需 Apple 付费账户或签名密钥。

通过后，从对应运行下载保留七天的 `guanlan-ios-unsigned`，解压后在文件所在目录执行 `shasum -a 256 -c *.ipa.sha256`。每个包都附有 JSON 摘要。

| 文件 | 选择条件 |
| --- | --- |
| `Guanlan-iOS-<版本>-unsigned.ipa` | 签名工具能保留并签署扩展，允许匹配的共享组 |
| `Guanlan-iOS-<版本>-app-only-unsigned.ipa` | 仅安装主应用 |

IPA 必须先签名才能安装。在受信任的本机签名工具中导入对应包，选用自己的账户和设备。若工具改写应用标识，核对扩展的父标识、共享组和后台任务标识。无法保持一致时用源代码安装。CI 只验证归档结构，第三方签名工具的兼容性需分别实测。

## 小组件和真机验收

共享默认关闭。先在登录页或设置中打开小组件测试，添加「概览」，发布两次示例，确认组件显示的计数随之改变，再清除共享数据。仅有主应用可写入文件不足以证明扩展能读取。验证通过后可只共享汇总，或逐台授权最多八个置顶项。共享文件使用中性编号和随机引用，扩展不读取中枢会话。组件可能出现在锁屏或待机显示中。

- 「首台共享设备」跟随共享顺序。可配置组件可选择特定编号和面板。取消共享后，旧链接会要求重新选择。若配置选择器不可用，使用静态组件。
- 采样满五分钟隐藏单项读数。中枢检查满十五分钟标记过期，一小时隐藏数值。系统控制实际刷新时间，清除文件后已渲染的内容可能短暂保留。
- 在 iOS 27 和 iPadOS 27 真机上分别验证签名续期前后的示例、冷启动与热启动链接、断网、锁屏隐私和后台受限状态。检查深浅色、最大动态字体、旁白、降低透明度、增强对比度、窗口缩放和多窗口。未完成这些检查前，不将模拟器结果视为真机验收。
