# Windows 内核传感器资产（x64）

本目录只存放 **Windows x64** 的内核级硬件传感器资产，随 x64 桌面端/安装包一起分发：

| 资产 | 来源 | 版本 / 校验 |
| --- | --- | --- |
| `pawnio/PawnIO_setup.exe` | <https://github.com/namazso/PawnIO.Setup/releases/tag/2.2.0>（`PawnIO_setup.exe`，3,410,960 B） | SHA-256 `1f519a22e47187f70a1379a48ca604981c4fcf694f4e65b734aaa74a9fba3032` |
| `librehardwaremonitor/LibreHardwareMonitorLib.dll` 及同目录依赖 | GitHub Release `v0.9.6` 的 `LibreHardwareMonitor.zip`（net472、PE x86-64） | SHA-256 `6ebc194316536ba61af5be24508ad9fcbb2ecc685e716c12e787c79530f66bf0` |

- `pawnio/PawnIO_setup.exe.source.json` 固定官方来源、x64 安装包 SHA-256，以及该安装包**内嵌**的 ARM64 驱动证据（`PawnIO.sys` 0xaa64 + `ntarm64` INF + Microsoft WHCP 签名的 `pawnio.cat`）。ARM64 驱动只作为上游事实被校验与记录，不落盘、不随 ARM64 产品分发。
- `pawnio/PawnIO_setup.exe.sha256` 是 x64 安装包的 SHA-256 sidecar。
- 校验入口：`pnpm verify:windows-hardware`（等价于 `node scripts/verify-windows-hardware-integrity.mjs`）。它同时校验 source metadata、sidecar、x64 安装包 SHA-256，并从安装包内存中解出、核对内嵌 ARM64 驱动包（不写出任何提取文件）。
- ARM64 载荷禁止包含本目录：`node scripts/verify-windows-hardware-integrity.mjs --arch arm64 <bundle-root>` 会拒绝任何 `windows-hardware/**` 文件/目录。原因见 [`docs/WINDOWS_ARM64.md`](../../docs/WINDOWS_ARM64.md)：LibreHardwareMonitor ARM64 CPU/opcode 支持尚未合入（PR #1945 关闭未合并，issue #1162 打开），GitHub Release 也只发布 x64 版 LHM；虽然 PawnIO 2.2.0 官方安装包内嵌 WHCP 签名的 ARM64 驱动，但在没有可用 ARM64 LHM 的情况下分发/安装该驱动没有收益，反而增加内核攻击面。

## 更新资产时

1. 从官方 GitHub Release 取得新资产，并用 GitHub API 返回的 `digest` 交叉核对 SHA-256；**不要**用 ARM64 或第三方重打包二进制替换 x64 资产。
2. 更新本目录二进制、`PawnIO_setup.exe.sha256`、`PawnIO_setup.exe.source.json` 以及 `scripts/verify-windows-hardware-integrity.mjs` 中的 `PAWNIO_PIN` 常量（ARM64 证据字段如上游 2.2.0 之后有变化需同步重解）。
3. 更新 `scripts/verify-windows-hardware-integrity.test.mjs` 与 `docs/WINDOWS_ARM64.md`，运行 `pnpm verify:windows-hardware`、`node --test scripts/verify-windows-hardware-integrity.test.mjs`。
4. 若上游发布新的 LibreHardwareMonitor，确认 GitHub Release 资产与 ARM64 支持状态后再决定是否更新 `librehardwaremonitor/`。
