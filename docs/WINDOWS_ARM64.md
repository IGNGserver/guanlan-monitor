# Windows ARM64 支持说明

> 适用分支：`feat/windows-arm64`。上游证据核对日期：**2026-12-20（UTC）**，核对对象为 GitHub API / 官方 Release 资产 / NuGet 包与上游源码；若上游发布新版本，本文与固定常量需要同步复核。

## 1. 结论

- **Windows x64**：保持完整能力。随包分发官方 `PawnIO_setup.exe` 2.2.0（x64 安装包）与 `LibreHardwareMonitorLib.dll` 0.9.6（x64），安装器会安装 PawnIO 内核驱动并启用 SYSTEM 硬件传感器 helper，采集 CPU 封装温度、风扇转速、电压等内核级传感器。
- **Windows ARM64**：只提供**标准操作系统与硬件指标**（CPU、内存、磁盘、网络、GPU 负载、进程等）；**不分发、不安装、不调用** x64 版本使用的内核驱动传感器栈（`windows-hardware/` 下的 PawnIO / LibreHardwareMonitor）。依赖该栈的附加传感器读数（CPU 封装温度、风扇转速、电压等）在 ARM64 上不可用或为空，`librehardwaremonitor` 传感器后端会明确报告为降级状态。
- **上游事实不是“没有 ARM64 构建”**，gating 的决定基于端到端可用性，而不是简单的“上游零 ARM64 产物”：
  - **PawnIO**：官方 2.2.0 安装包**确实内嵌 WHCP 签名的 ARM64 驱动**（`PawnIO.sys`，PE `0xaa64`，`ntarm64` INF，Microsoft WHCP 签名的 catalog）。它已被本仓库单独固定、校验并记录（见 §3.1），但**不随 ARM64 产品分发/安装**。
  - **LibreHardwareMonitor**：GitHub Release 资产**没有 ARM64 版** `LibreHardwareMonitorLib.dll`（v0.9.6 / v0.9.5 的 Release 只含 x64 `0x8664` 构建；v0.9.4 为旧 `0x014c` 构建）；NuGet 0.9.6 虽然包含 `win-arm64` 构建（由已合并的 PR #1941 生成），但 **ARM64 CPU/opcode 支持（PR #1945）在 2026-01-19 关闭且未合并**，issue #1162 仍打开，v0.9.6 源码仍无条件执行 x86 `cpuid`/`rdtsc` 机器码，CPU 组在 ARM64 上会崩溃；因此 ARM64 内核传感器栈端到端不可用。
- **PR 摘要口径**：`PawnIO ARM64 signed driver exists; verified/pinned separately; end-to-end LHM ARM64 kernel sensor support is not functional, so ARM64 probing is gated.`

> 注意：不要把 gating 理解为“上游没有 ARM64 产物”。准确事实以本文 §3 为准：PawnIO 2.2.0 内嵌 WHCP 签名的 ARM64 驱动并已被本仓库单独固定/校验；真正阻塞端到端采集的是 LibreHardwareMonitor 的 ARM64 CPU/opcode 支持缺失（PR #1945 关闭未合并、issue #1162 打开）与 GitHub Release 仅提供 x64 资产。Go 运行时的能力注释、`librehardwaremonitor` 降级 `Detail` 与测试已按此口径更新（见 §4）；仅 `.NET` 探针在 ARM64 被直接调用时的 guard 短句保留为 `Windows ARM64 不支持 x64 LibreHardwareMonitorLib/PawnIO 内核驱动`（指 ARM64 载荷不加载 x64 的 LHM DLL 与 PawnIO 栈，并非否认上游存在 ARM64 PawnIO 驱动；正常 ARM64 路径不会调用该探针，Go 返回的降级 `Detail` 为完整准确口径）。

## 2. 支持矩阵

| 能力 / 采集路径 | Windows x64 | Windows ARM64 |
| --- | --- | --- |
| 客户端与 agent 架构 | Electron x64 + Go `windows/amd64` | Electron arm64 + Go `windows/arm64`；独立 `-arm64` 安装包/便携包/更新包，不跨架构回退 |
| 标准 OS / 硬件指标（gopsutil、WMI/CIM、GPU 性能计数器、`nvidia-smi`、`smartctl`、磁盘 SMART、任务管理器等） | 正常 | 正常（与 x64 相同的 Go 采集路径） |
| 内核级传感器（CPU 封装温度、风扇转速、电压等，依赖 PawnIO + LibreHardwareMonitor） | 完整支持：安装 PawnIO 驱动，加载 x64 LHM 0.9.6，启用 .NET 探针与 SYSTEM helper | **不支持 / 降级**：不安装 PawnIO、不加载 LHM；`librehardwaremonitor` 后端报降级，相关读数为空 |
| `LibreHardwareMonitorLib.dll` | 随包分发 x64 0.9.6（`6ebc1943…`），由 Go 采集器调用 .NET 探针 | 不随包分发；`hardware-sensor-probe/` 仅作 ARM64 构建覆盖，Go 运行时不会调用；直接调用会被 Program.cs 的 ARM64 guard 降级 |
| PawnIO 内核驱动 | 随包分发官方 2.2.0 安装包（x64 外层安装器 + x64 驱动集），安装前检查既有共享驱动并校验 Authenticode | 不随包分发、不安装；纯 ARM64 安装器在编译期剔除，通用安装器运行时 `${IsNativeARM64}` 跳过并清理遗留 helper 注册 |
| SYSTEM 硬件传感器计划任务（`install-hardware-helper`） | 按模式安装/保留 | 不安装；若旧版 x64 安装留下注册则移除 |
| GPU 传感器 | LHM（NVIDIA/AMD/Intel）+ 标准路径 | 仅标准路径（GPU 性能计数器、`nvidia-smi` 等）；LHM 对 Qualcomm Adreno/NPU 的支持仍未合入（PR #2329、issue #1728 打开） |
| 安装器/更新包命名 | `…-Setup-v<版本>-x64.exe` / `…-Portable…-x64.zip` / `…-Update…-x64.zip` | `…-arm64.*`，与 x64 完全独立，不互相替换 |

## 3. 上游证据

### 3.1 PawnIO：官方 2.2.0 安装包内嵌 WHCP 签名的 ARM64 驱动

#### 3.1.1 官方发布

`namazso/PawnIO.Setup` 是官方发布仓库（README 原文：*This repository hosts PawnIO official releases.*），驱动源码在 `namazso/PawnIO`（README 指向 <https://pawnio.eu/> 下载）。

| Tag | 发布时间（UTC） | 资产 | 大小 | SHA-256 |
| --- | --- | --- | --- | --- |
| **2.2.0（最新）** | 2026-03-15T15:49:08Z | `PawnIO_setup.exe` | 3,410,960 B | `1f519a22e47187f70a1379a48ca604981c4fcf694f4e65b734aaa74a9fba3032` |
| 2.1.0 | 2026-02-12T23:09:15Z | `PawnIO_setup.exe` | 3,225,016 B | `a3a46226c5e2824f4cdd42be0eecbabfc672c86f7889710f5ab1e6ad385b47a0` |
| 2.0.1 | 2025-06-29T17:14:06Z | `PawnIO_setup.exe` | 5,254,344 B | `3a34b5df231f10f252c4b50d3c777534b2a2cec5e1df9466ab2dca401c068c44` |
| 2.0.0 | 2025-05-24T19:09:54Z | `PawnIO_setup.exe` | 4,413,024 B | 无 digest |

- 来源：<https://github.com/namazso/PawnIO.Setup/releases>；固定资产 URL：<https://github.com/namazso/PawnIO.Setup/releases/download/2.2.0/PawnIO_setup.exe>；GitHub API `releases/latest` 返回 `2.2.0`，tags 为 `2.2.0 / 2.1.0 / 2.0.1 / 2.0.0`。**截至 2026-12-20 没有比 2.2.0 更新的官方发布。**
- `2.0.1` 发布说明明确写了 **“Fix installation on ARM64”**；`2.0.0` 发布说明为 “Same contents, new installer”。
- 驱动源码仓库 `namazso/PawnIO`：无 GitHub Release；tags 为 `2.2.0 / 2.1.0 / 2.0.0 / 1.0.0`（最新 `2.2.0`）；`2.2.0` 对应提交 `5cdf470831fdfff3f7f1d06363ca6b230f3bf35a`（2026-03-15，`Release 2.2.0`）；`master` 在 2026-08-14 仍有新提交（`9d529658`），但未发布新 tag/Release。
- 本仓库固定的 `agents/windows-hardware/pawnio/PawnIO_setup.exe` 的本地 SHA-256 与 GitHub API 返回的资产 `digest` 完全一致（`1f519a22…3032`），即官方 2.2.0 x64 资产。

#### 3.1.2 安装包结构与可复现提取

固定安装器是 **PE32+ x86-64**（machine `0x8664`，6 个 section，含 Authenticode 签名；签名主体 `CN=namazso.eu`，签发者 `GLOBALTRUST 2015 CODESIGNING 1`）。它并不是“只有 x64 驱动”的单架构包：

1. `.rsrc` 中存在 `RCDATA/105/1033` 资源（22448 B 的 BMP 等图标之外，`RCDATA` 类型 `10`、ID `105`、语言 `1033`），压缩数据 2,919,482 B（SHA-256 `f98ce0660a9e304cb83eb608f80741220578b29527aca0a94d4b4d449c1cfe8b`），为 **zstd** 帧（magic `28 B5 2F FD`）。
2. zstd 解压得到 **Microsoft Cabinet（MSCF）** 24,066,685 B（SHA-256 `c2f74446ddebabeeaa8a5fe36c3be3622edb4fac0635d81abba331a817f432b0`），共 **13 个 folder、25 个文件**；本安装包内所有 folder 的压缩类型均为 0（未压缩）。
3. CAB 中实际包含 **4 套驱动包**（x64/ARM64 × 签名/`unrestricted` 变体），以及两套架构的 `PawnIOLib.dll`、`PawnIOUtil.exe`、PDB 和头文件：

| CAB folder | 架构 / 变体 | `PawnIO.sys` | `PawnIO.inf` | `pawnio.cat` | Microsoft WHCP 签名 |
| --- | --- | --- | --- | --- | --- |
| **3** | **ARM64 正式签名** | 640,608 B，PE `0xaa64`，SHA-256 `8113d5850e4d7d2cbf7573b12a1de57f254f51b925b017e105fb558ce3a16600` | 1,214 B，`ntarm64`，SHA-256 `9989a2d6985f1131dc7618cb0a4e76f5e59c4837c5057ed765b80bc979ac00cb` | 11,739 B，SHA-256 `d95848578d62d33d9eed30b7478d323611818ff6a38c43363aca58777e2f8d35` | 是（驱动内嵌嵌套 WHCP 签名 + catalog 由 WHCP 签名） |
| 5 | ARM64 `unrestricted` 变体 | 630,120 B，PE `0xaa64`，SHA-256 `c541eed39d99ee388b51bbc9d479f5dafd474d4b5370e3463193ab8d72fd1f22` | 同上 `ntarm64` | 6,719 B，SHA-256 `6fa9d54541f5fde0117936c574bff754a0effa39fe53cb65e784e94ed715ec34` | 否（无嵌套 WHCP 签名；catalog 不含签名证书） |
| 9 | x64 正式签名 | 136,504 B，PE `0x8664`，SHA-256 `fca6e7d58b0cf38dbb913a2b9e532f48629145d395f454b16a9f58e97b8d3940` | 1,214 B，`ntamd64`，SHA-256 `7c1c203e13693531243fbee3cb87d7b79170eae89f5729b3f41387fe68a54f0b` | 11,735 B，SHA-256 `a37d46840280efec92063d3a21014c803939e599b4c0da4a4d063b79eeca9446` | 是 |
| 11 | x64 `unrestricted` 变体 | 126,016 B，PE `0x8664`，SHA-256 `4383a699eed9de0cf73eca3739b227dc07769e964381867dd482bf0760bf94cc` | 同上 `ntamd64` | 2,310 B，SHA-256 `01c1bf0ed6b866cceaff04f197ddafb085ab7262987a595755ec16a4862414c6` | 否 |

补充证据：

- **ARM64 用户态组件**：`PawnIOLib.dll` 39,248 B，PE `0xaa64`，SHA-256 `522ae81361b34b27c8aa7ec605a528816d900ab581c8c3765249fb42c1c957be`；`PawnIOUtil.exe` 307,824 B，PE `0xaa64`，SHA-256 `0b4c86aed3c9f3ecb650f1e8a297bec1898a0ffc6778ed2d20cc2c4db48c143c`（x64 对应文件位于 folder 7：`PawnIOLib.dll` 39,248 B `d71f6262…`、`PawnIOUtil.exe` 316,088 B `8f26e2e5…`）。
- **INF（ARM64 正式集）**：`Class = SoftwareDevice`、`Provider = "namazso"`、`CatalogFile = PawnIO.cat`、`DriverVer = 03/11/2026,2.2.0.0`、`[Manufacturer] "namazso" = Standard,ntarm64.10.0...17763`、`Root\PawnIO`、`DefaultDestDir = 13`、`AddService = PawnIO,2,...`（`SERVICE_KERNEL_DRIVER`、`SERVICE_DEMAND_START`）、`ServiceBinary = %13%\PawnIO.sys`。
- **WHCP 签名与 catalog 绑定**：
  - `pawnio.cat`（ARM64 正式集）的 PKCS#7 证书链：`CN=Microsoft Windows Hardware Compatibility Publisher`（`O=Microsoft Corporation`），签发者 `CN=Microsoft Windows Third Party Component CA 2014`，根 `CN=Microsoft Root Certificate Authority 2010`。
  - `PawnIO.sys`（ARM64 正式集）的 Authenticode 同时含发布者签名（`CN=namazso.eu`，`GLOBALTRUST 2015 CODESIGNING 1`）与**嵌套 Microsoft WHCP 签名**（OID `1.3.6.1.4.1.311.2.4.1`，`CN=Microsoft Windows Hardware Compatibility Publisher`，同一 Microsoft 证书链）。x64 正式集（folder 9）结构相同；`unrestricted` 变体（folder 5/11）只有发布者签名，没有嵌套 WHCP 签名。
  - catalog 成员绑定：按 Authenticode 规则（跳过 PE checksum、security directory 项与证书表）计算 ARM64 `PawnIO.sys` 的 SHA-256 为 `0863668e8830f0e6624126732696cd1270af1dadbc1bd8ac2b989a1513fc4646`，该 32 字节摘要出现在 `pawnio.cat` 中；`PawnIO.inf` 的 SHA-256 同样出现在 `pawnio.cat` 中（x64 集对应摘要 `29063e0a…`）。即 catalog 确实覆盖该 ARM64 `PawnIO.sys` 与 `PawnIO.inf`。
- **上游 issue 交叉印证**：<https://github.com/namazso/PawnIO.Setup/issues/11>（2026-06-26，open）由第三方报告者明确指出：`PawnIO_setup.exe` 2.2.0.0 捆绑两套驱动构建 —— `PawnIO.sys`（signed，来自 `cmake-build-release{x64,arm64}`，正常安装）与 `PawnIO_unsigned.sys`（来自 `cmake-build-releaseunrestricted{x64,arm64}`，`unrestricted` 选项）；并指出后者未真正编译 `PAWNIO_UNRESTRICTED` 旁路、仍会校验模块签名。该 issue 与我们从 CAB 提取的四套文件及签名结构一致。
- **安装器如何选择架构**：反汇编 2.2.0 安装器可见，它从 `KUSER_SHARED_DATA.NativeProcessorArchitecture`（`0x7FFE026A`，见 phnt `KUSER_SHARED_DATA` 定义）读取原生架构，只接受 `9`（AMD64）与 `12`（ARM64）；其他值输出 `Unsupported processor architecture: %d` 并失败。ARM64 分支会按 `unrestricted` 标志选择 ARM64 驱动集，x64 分支选择 x64 集；安装路径为 `%ProgramFiles%\PawnIO`（含 `uninstall.exe`、注册表卸载项），并声明要求 Windows 10 RS5 及以上。因此官方 x64 外层安装器在 Windows 11 ARM64 上以 x64 模拟运行后，会安装 ARM64 驱动包。
- **上游源码**（tag `2.2.0`）：
  - `CMakeLists.txt`：`project(PawnIO ... VERSION 2.2.0)`；`PawnIO/CMakeLists.txt` 第 7 行在 `WDK_PLATFORM=arm64` 时编入 `src/msrmrs.cpp`，第 71–74 行设置 `INF_ARCH ntarm64` / `ntamd64`，`INF2CAT` 使用 `10_RS5_${WDK_PLATFORM},…,10_GE_${WDK_PLATFORM},…`。
  - `cmake/FindWdk.cmake` 第 109–115 行根据编译目标识别 `x86`/`arm64`/`x64`，第 173 行链接 `arm64rt.lib`。
  - `PawnIO/src/msrmrs.cpp` 为 ARM64 生成 `mrs`/`msr` 系统寄存器桩数组（`.msrmrs` 可执行段）。
  - 提交历史：`6bca7279`（2026-02-11，“Port everything to CMake”）；tag `2.2.0` 之后 `master` 还有 `1f523bf1`（2026-08-13，“Stop truncating ARM64 system register access to 32 bits”）等修复，**尚未进入 2.2.0 发布资产**。

#### 3.1.3 本仓库如何固定与校验 ARM64 证据

- `agents/windows-hardware/pawnio/PawnIO_setup.exe.source.json` 在原有 `name` / `version` / `source` / `sha256` 之外新增：
  - `architectures: ["x64", "arm64"]`；
  - `embedded.cabinet`：`resource`、压缩/解压 SHA-256、folder/file 数；
  - `embedded.arm64`：`variant: "signed-whcp"`、CAB folder 3、驱动/INF/catalog 文件名与 SHA-256、PE machine `0xaa64`、`ntarm64`、`DriverVer`、发布者、嵌套 WHCP 签名者、catalog 签名者/签发者/根。
- `scripts/verify-windows-hardware-integrity.mjs` 内置同一组 `PAWNIO_PIN` 常量，并在默认 / `--arch x64` 校验时：
  1. 校验 source metadata 的 x64 固定值、`architectures`、`embedded.cabinet` 与 `embedded.arm64` 全部字段；
  2. 校验 sidecar 与 `PawnIO_setup.exe` 的 x64 SHA-256（行为与旧版一致）；
  3. 在内存中解析 PE 资源 `RCDATA/105/1033` → `zlib.zstdDecompressSync` → 解析 MSCF → 定位满足 `ntarm64` + `0xaa64` + WHCP catalog 签名 + catalog 绑定驱动/INF 的唯一驱动组；
  4. 断言驱动 SHA-256、PE machine、INF SHA-256/架构/版本/日期、catalog SHA-256/签名者/签发者/根、驱动发布者/嵌套 WHCP 签名 OID 等均与固定常量一致；**不会把提取出的二进制写入磁盘，也不提交提取产物**。
- 需要 Node.js `zlib.zstdDecompressSync`（Node ≥ 22.15；本仓库 CI 使用 Node 22 最新版，本机验证使用 Node v24.18.0）。`--arch arm64 <bundle-root>` 路径不依赖 zstd。

### 3.2 LibreHardwareMonitor：GitHub Release 无 ARM64 资产（v0.9.5+ 仅 x64）；NuGet ARM64 构建存在但 CPU 支持未合入

#### 3.2.1 官方 GitHub Release（v0.9.6 为最新）

| Tag | 发布时间（UTC） | 资产 | 大小 | SHA-256 | LHM DLL 架构 |
| --- | --- | --- | --- | --- | --- |
| **v0.9.6（最新）** | 2026-02-14T11:44:20Z | `LibreHardwareMonitor.zip`（net472） | 6,632,626 B | `086d9f1b5a99e643edc2cfaaac16051685b551e4c5ac0b32a57c58c0e529c001` | `LibreHardwareMonitorLib.dll` 1,203,200 B，PE `0x8664`，SHA-256 `6ebc194316536ba61af5be24508ad9fcbb2ecc685e716c12e787c79530f66bf0` |
| v0.9.6 | 同上 | `LibreHardwareMonitor.NET.10.zip` | 8,889,121 B | `29739c4959b01b348fddad87664066634bcfd4f46e9bf41e4e916c318bcfdb99` | `LibreHardwareMonitorLib.dll` 1,214,976 B，PE `0x8664`，SHA-256 `984b539048880d37257a5edeab36378152c54943069f400d68a34565292d35da` |
| v0.9.5 | 2026-01-07T22:47:11Z | `LibreHardwareMonitor.zip` / `.NET.10.zip` | 8,605,589 B / 10,861,580 B | `a37011fb…` / `1e6c072e…` | 各自仅 1 个 LHM DLL，PE `0x8664` |
| v0.9.4 | 2024-11-24T10:53:27Z | `LibreHardwareMonitor-net472.zip` | 1,930,741 B | 无 digest | 仅 1 个 LHM DLL，PE `0x014c`（旧 AnyCPU/x86 构建） |

- 来源：<https://github.com/LibreHardwareMonitor/LibreHardwareMonitor/releases>；`releases/latest` 返回 `v0.9.6`；共 12 个 tag（`v0.8.5`…`v0.9.6`）。**截至 2026-12-20 没有比 v0.9.6 更新的 GitHub Release。**
- v0.9.6 对应提交 `3d331e3370efb858411f19511373eff65a218701`（2026-02-14，“Bump version from 0.9.5 to 0.9.6”）。
- 对 v0.9.6、v0.9.5、v0.9.4 的 zip 逐一检查：每个 zip **只有 1 个** `LibreHardwareMonitorLib.dll`；v0.9.6/.NET.10 与 v0.9.5/.NET.10 里的 `arm64` 目录只属于 `Mono.Posix.NETStandard`（linux-arm64）与 `System.IO.Ports.Native`（android/linux/maccatalyst/osx arm64），**不存在 `runtimes/win-arm64/` 或 ARM64 版 LHM DLL/运行时**。v0.9.4 及更早的 Release 资产同样不含 ARM64 LHM DLL（v0.9.4 仅有 net472 zip）。
- 本仓库 `agents/windows-hardware/librehardwaremonitor/LibreHardwareMonitorLib.dll`（1,203,200 B，SHA-256 `6ebc1943…6bf0`，PE `0x8664`，IL-only，版本资源 `0.9.6+3d331e3370efb858411f19511373eff65a218701`）与 v0.9.6 `LibreHardwareMonitor.zip` 中的 DLL **逐字节一致**；同目录依赖（`HidSharp.dll`、`DiskInfoToolkit.dll`、`RAMSPDToolkit-NDD.dll`、`System.*.dll` 等，除 LHM DLL 外为 `0x014c`/AnyCPU）也是 x64 使用的一组 x64 资产。
- 上游仓库 `.github/workflows/master.yml` 的发布构建：应用只用 `dotnet build LibreHardwareMonitor\LibreHardwareMonitor.csproj -c Release -p:Platform=x64` 构建（上传 `LibreHardwareMonitor` / `.NET 10` 两个 x64 应用 artifact）；库步骤才额外构建 x86 与 ARM64（上传 `LibreHardwareMonitorLib (ARM64)` artifact），并通过 `nuget push` 发布 NuGet 包。仓库没有自动创建 GitHub Release 的 workflow；官方 Release 资产只包含 x64 应用产物。

#### 3.2.2 NuGet 0.9.6 确实包含 `win-arm64` 构建（但未被本产品采用）

- 包：`LibreHardwareMonitorLib` **0.9.6**；页面 <https://www.nuget.org/packages/LibreHardwareMonitorLib/0.9.6>；nupkg 直链 <https://api.nuget.org/v3-flatcontainer/librehardwaremonitorlib/0.9.6/librehardwaremonitorlib.0.9.6.nupkg>，7,161,119 B，SHA-256 `60db5e0d9135f4658b385cae139d3b9eaeac0a8e867d322d20b5dbe4c4039197`。
- 可信性/来源：NuGet 包所有者 `lhm`；nuspec 的 `<repository type="git" url="https://github.com/LibreHardwareMonitor/LibreHardwareMonitor" commit="3d331e3370efb858411f19511373eff65a218701" />` 与 v0.9.6 tag 一致；包内 `.signature.p7s` 为 NuGet.org 仓库签名（签名者 `CN=NuGet.org Repository by Microsoft`）；上游 `master.yml` 有 `nuget push` 发布步骤。**它是官方仓库构建的官方 NuGet 包，但不是 GitHub Release 资产。**
- 包内 `runtimes/win-arm64/` 的 LHM DLL（PE `0xaa64`）：
  - `runtimes/win-arm64/lib/net472/LibreHardwareMonitorLib.dll`：1,203,200 B，SHA-256 `155a6df244002b2f399f09edb881ec148f0e6545f1e494af657d5666093d86d2`；
  - `runtimes/win-arm64/lib/net10.0/LibreHardwareMonitorLib.dll`：1,214,976 B，SHA-256 `f79b278808e5081446a31ec699347aac3acbc1b5532ce0edddc44d819a0e5b03`；
  - 同包 `runtimes/win-x64/` 对应 DLL 为 `6ebc1943…`（net472，与仓库随包一致）与 `984b5390…`（net10.0）。
- 说明：`win-arm64` DLL 能**编译/打包**，不代表 ARM64 上**功能可用**（见 §3.2.3）。本产品 ARM64 不采用该 NuGet DLL：不替换随包 x64 LHM、不默认关闭 CPU 去“碰运气”。

#### 3.2.3 ARM64 CPU/opcode 支持未合入，v0.9.6 在 ARM64 上执行 x86 机器码

时间线与状态（截至 2026-12-20）：

| 项 | 状态 | 关键事实 |
| --- | --- | --- |
| PR #1939 “Multi-platform build process…” | **已合并**（2025-10-06） | 多平台构建/NuGet 发布流程 |
| PR #1941 “Add ARM64 platform support to build and projects” | **已合并**（2025-10-07，`ceaf0747…`） | 只改构建/project：`Platforms x64;x86;ARM64`、`RuntimeIdentifiers win-x64;win-x86;win-arm64`、workflow 增加 ARM64 库构建；**不包含 ARM64 运行时代码** |
| PR #1945 “Add ARM64 support for CPU detection and opcodes” | **关闭未合并**（2026-01-19T14:07:33Z；`merged=false`、`merged_at=null`） | 补丁试图在 `CpuId` 中用 WMI 取 ARM64 CPU 信息、在 `OpCode.Open()` 为 ARM64 提供 dummy `CpuId`/`Rdtsc`、增加 `ArmCpu`；作者 2026-01-19 评论表示不再继续、没有 ARM64 设备。该补丁不在 v0.9.6，也不在 `master`（2026-12-20 检查 `master` 的 `OpCode.cs` 无 ARM64 分支） |
| Issue #1162 “Support for ARM64” | **open**（2023-09-07 创建，label `on hold`） | 报错栈：`SEHException` at `LibreHardwareMonitor.Hardware.Cpu.CpuId..ctor` → `CpuId.Get` → `CpuGroup.GetProcessorThreads` → `CpuGroup..ctor` → `Computer.AddGroups` → `Computer.Open`；2025-10-07 评论仍复现于 `0.9.5-pre498`（Windows 11 ARM64 on macOS 虚拟化） |
| Issue #1940 “0.9.5-pre497-pre498 ARM64 Build Issue” | **open**（2025-10-06） | 消费方 ARM64 构建中 `LibreHardwareMonitorLib.dll` 未被打包的问题；侧面说明 ARM64 构建长期缺乏端到端验证 |
| PR #2329 “add support for Qualcomm ARM64 CPUs and Adreno GPUs with ARM” | **open**（2026-04-19 创建，2026-12-06 仍有更新） | 作者在 Windows on ARM 上自测可用，但维护者要求拆分；尚未合并/发布 |
| Issue #1728 “No GPU and NPU Metrics for Snapdragon X Elite / Adreno X1-85” | **open**（2025-05-20） | LHM 在 ARM64 设备上无法读取 Qualcomm GPU/NPU 指标 |
| Issue #1373 “CPU load and CPU temperature not calculated on ARM64 machine” | closed（2024-07-20） | ARM64（Snapdragon 8cx Gen 3）历史反馈：GUI（x64 模拟运行）可见 CPU 传感器，编程调用不可用 |

v0.9.6 源码中的具体代码路径（commit `3d331e33…`）：

- `LibreHardwareMonitorLib/Hardware/OpCode.cs`（210–264 行）：`Open()` 只按 `IntPtr.Size == 4` 选择 32/64 位 x86 机器码数组；64 位时固定 `Rdtsc64`（含 `0F 31`）与 `CpuId64Windows`（含 `0F A2`），用 `VirtualAlloc(PAGE_EXECUTE_READWRITE)` 写入并通过 `Marshal.GetDelegateForFunctionPointer` 暴露为 `Rdtsc`/`CpuId` 委托；**没有 `RuntimeInformation.ProcessArchitecture` 或 ARM64 分支**。
- `Hardware/Cpu/CpuId.cs`（41、60、83、107、113 行）：构造函数直接调用 `OpCode.CpuId(...)`。
- `Hardware/Cpu/CpuGroup.cs`（21、136 行）：构造时 `GetProcessorThreads()` 对每个处理器/线程调用 `CpuId.Get(i, j)`。
- `Hardware/Cpu/GenericCpu.cs`（178、184、239 行）：更新 CPU 负载/时间戳时调用 `OpCode.Rdtsc()`。
- `Hardware/Computer.cs`（516、528–529 行）：`Open()` 无条件调用 `OpCode.Open()`；`AddGroups()` 在 `_cpuEnabled` 为真时 `Add(new CpuGroup(_settings))`。
- 本仓库探针 `tools/HardwareSensorProbe/Program.cs` 明确设置 `IsCpuEnabled = true`，因此 ARM64 上会进入 `CpuGroup` → `CpuId` → 执行 x86 `cpuid`：在 ARM64 原生 .NET 进程中触发 `SEHException`/非法指令（issue #1162 的调用栈），或（若直接加载 x64 LHM DLL）先因 PE machine `0x8664` 触发 `BadImageFormatException`。
- **如果关闭 CPU 组**：`CpuGroup` 不会被加入，`OpCode.CpuId`/`Rdtsc` 在库内只被 CPU 相关类调用（全库 `OpCode.` 引用仅见 `Computer`、`CpuId`、`GenericCpu`），所以非 CPU 组（部分 Storage/Motherboard/Network 等）在一个 `win-arm64` LHM 构建上**理论上**可能初始化；但：
  1. `Computer.Open()` 仍无条件分配 RWX 内存并写入 x86 桩代码，只是尚未执行；
  2. 官方 GitHub Release 不提供 ARM64 资产，NuGet ARM64 构建未被上游做过 ARM64 功能验证（issue #1162/#1940/#1945 均未解决）；
  3. GPU 侧的 NVIDIA/AMD/Intel 原生 SDK 与 `IntelGpuGroup`/`Ipc` 依赖 CPU，Qualcomm Adreno/NPU 支持（PR #2329/#1728）未合入；
  4. 本产品的目标是内核级传感器（CPU 封装温度/风扇/电压）；关闭 CPU 等于放弃核心能力，还要替换随包 DLL、重打包依赖并在 `windows-11-arm` 上重新验收，风险与收益不成立。
- 因此本 PR **不宣称任何 LHM 组件在 ARM64 上受支持**；ARM64 上不调用 LHM 探针，`librehardwaremonitor` 后端返回明确的降级状态。

## 4. 为什么选择 gating（以及当前实现位置）

**决策（Policy A）**：ARM64 载荷/运行时 gate 掉 x64-only 内核传感器栈；x64 行为与固定值保持不变；把 PawnIO ARM64 驱动事实与 LHM 功能缺口如实记录并分别固定。

理由：

1. **端到端不可用**：CPU 封装温度/风扇/电压依赖 `PawnIO 驱动 + LHM CPU 组`；LHM 的 ARM64 CPU/opcode 支持（PR #1945）关闭未合并，issue #1162 打开，v0.9.6 仍执行 x86 机器码；GitHub Release 仅 x64。
2. **安装未使用的内核驱动没有收益**：PawnIO 2.2.0 确实带 WHCP 签名的 ARM64 驱动，但当前没有可用的 ARM64 LHM 去消费它；默认在 ARM64 上安装内核驱动会增加攻击面、提权/重启/兼容性成本，且无法带来传感器读数。
3. **不拿未验证的 NuGet ARM64 DLL 冒险**：即使替换成 NuGet `win-arm64` 构建，核心 CPU 路径仍会崩；“默认关闭 CPU + 依赖非 CPU 组”既无上游支持也无 `windows-11-arm` 验收，属于未经验证的降级替代方案。
4. **与 Go 运行时 gate 一致**：Go 侧已决定 ARM64 不解析 dotnet、不启动探针、不广告 LHM provider；安装器也不再安装驱动/helper；保持各层一致可避免“装了驱动但没人用”或“探针被直接调用崩溃”。

各层 gate（与并发队友的改动对应）：

| 层 | 位置 | 行为 |
| --- | --- | --- |
| 构建 / CI | `.github/workflows/ci.yml`、`.github/workflows/release-test.yml` | Windows 矩阵含 `x64`（`windows-latest` / `win-x64`）与 `arm64`（`windows-11-arm` / `win-arm64`）；x64 复制 `agents/windows-hardware` 并跑 `pnpm verify:windows-hardware` / `verify-windows-hardware-integrity.mjs`（`release-test.yml` 另用 `Get-AuthenticodeSignature` 校验 PawnIO 安装器）；ARM64 只发布 `hardware-sensor-probe`（`-r win-arm64`），断言 `release/desktop-agent/windows-hardware` 不存在，并跑 `verify-windows-hardware-integrity.mjs --arch arm64 release/desktop-agent`（打包后再对 `win-arm64-unpacked` 跑同一 verifier） |
| 打包 | `apps/desktop/package.json`、`scripts/verify-windows-desktop-package.mjs` | 按架构产出 `-x64` / `-arm64` NSIS/Portable/Update 资产；`verifyWindowsDesktopPackage(root, "x64")` 要求 `resources/agent/windows-hardware/librehardwaremonitor/LibreHardwareMonitorLib.dll` 与 `…/pawnio/PawnIO_setup.exe`；`"arm64"` 的必需清单不含 `windows-hardware`，并拒绝 `resources/agent/windows-hardware` 目录/文件 |
| 安装器 | `apps/desktop/build/installer.nsh`、`scripts/verify-windows-installer-config.mjs` | 纯 ARM64（`APP_ARM64 && !APP_64` → `DSC_ARM64_ONLY`）在编译期剔除 `DSC_DetectPawnIO` 与 PawnIO 安装；通用安装器（`APP_64 + APP_ARM64`）在运行时 `${If} ${IsNativeARM64}` 跳过 PawnIO 安装并卸载遗留 helper 任务；x64 安装逻辑不变 |
| Go 运行时 | `agents/internal/agentconfig/config.go`、`agents/internal/collector/collector.go`、`windows_lhm_worker.go` 等 | `WindowsKernelSensorProbingSupported(goos, goarch)` 仅 `windows/amd64` 为真；`WindowsKernelSensorProbingDegraded()` 下不解析 `dotnet.exe`、不启动 `.NET` 探针/PowerShell LHM worker，返回空的 `librehardwaremonitor` 降级后端；`degradedWindowsKernelSensorBackend` 的 `Detail` 明确说明 LHM 官方 Release 仅 x64、ARM64 CPU/opcode 尚未合入（issue #1162 / PR #1945）、PawnIO ARM64 签名驱动虽存在但未随 ARM64 分发/安装、无法端到端取数，标准系统/硬件指标继续；`hardware-sensor-probe` CLI 返回降级 JSON；`windows_arch_gating_test.go` 断言上述准确片段并拒绝旧的不准确文案；标准 gopsutil/WMI/CIM/GPU 计数器/`nvidia-smi`/`smartctl`/磁盘 SMART 路径继续 |
| .NET 探针（纵深防御） | `tools/HardwareSensorProbe/Program.cs` | `Main` 开头在加载 LHM DLL 之前检查 `OperatingSystem.IsWindows() && (ProcessArchitecture == Arm64 \|\| OSArchitecture == Arm64)`；命中则直接输出降级 JSON 并 `exit 0`：`{"snapshots":[],"pawnIo":{"available":false,"installed":null,"loaded":null,"version":"","error":"Windows ARM64 不支持 x64 LibreHardwareMonitorLib/PawnIO 内核驱动；已降级跳过低级硬件传感器探测，标准系统/硬件指标由 Go 采集路径提供。"}}`；该短句仅用于直接调用探针的兜底，正常 ARM64 路径由 Go 返回上述完整降级 `Detail`；x64 路径完全不变 |
| 资产校验 | `scripts/verify-windows-hardware-integrity.mjs` + `.source.json` + tests | x64：metadata / sidecar / 安装包 SHA-256 + 内嵌 ARM64 驱动证据固定校验；arm64：`--arch arm64 <bundle-root>` 拒绝任何 `windows-hardware/**` 内容（含两个明确内核资产与任意伴随文件/空目录），并拒绝无效/空根目录 |

ARM64 上**实际分发**的内容：Electron arm64 应用、Go arm64 `device-state-console-agent.exe` / `device-state-console-agent-backend.exe` / `guanlan-agent.exe`、`hardware-sensor-probe/`（win-arm64 构建产物，仅作构建覆盖；Go 不会调用；直接调用走降级 JSON）、`app.asar` 等；**没有** `windows-hardware/`、PawnIO 安装器或 LHM DLL。

## 5. 验证命令与限制

### 5.1 命令与 CLI 契约

`scripts/verify-windows-hardware-integrity.mjs`：

| 调用 | 行为 | 退出码 |
| --- | --- | --- |
| `node scripts/verify-windows-hardware-integrity.mjs`（无参数） | x64：metadata 固定 + sidecar + 默认 `PawnIO_setup.exe` SHA-256 + 内嵌 ARM64 驱动证据（`RCDATA/105/1033` → zstd → CAB → folder 3 驱动/INF/catalog/签名/绑定） | 0 通过 / 1 失败 |
| `node scripts/verify-windows-hardware-integrity.mjs [PawnIO_setup.exe]`（旧位置参数） | 同上，校验指定安装包（仍要求等于固定 x64 哈希） | 0 / 1 |
| `node scripts/verify-windows-hardware-integrity.mjs --arch x64 [PawnIO_setup.exe]` 或 `--arch=x64 …` | 显式 x64，同上 | 0 / 1 |
| `node scripts/verify-windows-hardware-integrity.mjs --arch arm64 <bundle-root>` 或 `--arch=arm64 …` | 校验 `<bundle-root>` 为存在、非空目录，且其下**任意层级**不存在 `windows-hardware` 目录/文件（覆盖 `windows-hardware/pawnio/PawnIO_setup.exe`、`windows-hardware/librehardwaremonitor/LibreHardwareMonitorLib.dll` 及伴随文件/空目录；大小写不敏感） | 0 干净 / 1 违规或根目录无效/为空 |
| `node scripts/verify-windows-hardware-integrity.mjs --help` 等未知参数 | 报错并打印用法 | 1 |

成功输出示例：

```text
# x64
PawnIO integrity verified: 1f519a22e47187f70a1379a48ca604981c4fcf694f4e65b734aaa74a9fba3032
PawnIO embedded ARM64 driver verified: 8113d5850e4d7d2cbf7573b12a1de57f254f51b925b017e105fb558ce3a16600 (0xaa64, ntarm64, Microsoft Windows Hardware Compatibility Publisher, catalog d95848578d62d33d9eed30b7478d323611818ff6a38c43363aca58777e2f8d35)

# arm64
Windows ARM64 hardware assets verified: no x64-only kernel sensor assets under <resolved-root>
```

失败输出（stderr，退出码 1）：

```text
[verify-windows-hardware-integrity] PawnIO SHA-256 mismatch for <path>: <digest>
[verify-windows-hardware-integrity] PawnIO embedded ARM64 metadata is not pinned (driverSha256).
[verify-windows-hardware-integrity] Windows ARM64 payload must not contain x64-only kernel sensor assets: release/desktop-agent/windows-hardware/pawnio/PawnIO_setup.exe
[verify-windows-hardware-integrity] Windows ARM64 bundle root is empty: <root>
```

常用组合：

```bash
pnpm verify:windows-hardware
node --test scripts/verify-windows-hardware-integrity.test.mjs
node scripts/verify-windows-hardware-integrity.mjs --arch arm64 release/desktop-agent
node scripts/verify-windows-hardware-integrity.mjs --arch arm64 <unpacked>
node scripts/verify-windows-desktop-package.mjs <unpacked> x64|arm64
pnpm verify:windows-installer

# 探针构建（本机 SDK 10.0.405 已验证；win-arm64 产物 apphost/DLL 为 PE 0xaa64，win-x64 为 0x8664）
dotnet publish tools/HardwareSensorProbe/HardwareSensorProbe.csproj -c Release -r win-x64 --self-contained false -o <out-x64>
dotnet publish tools/HardwareSensorProbe/HardwareSensorProbe.csproj -c Release -r win-arm64 --self-contained false -o <out-arm64>
```

> x64 内嵌 ARM64 驱动校验依赖 Node.js `zlib.zstdDecompressSync`（Node ≥ 22.15）；本仓库 workflow 使用 Node 22 最新版，本机使用 Node v24.18.0。若在不支持的旧 Node 上运行，x64 校验会明确报错而不是跳过。

### 5.2 本机已执行与结果（2026-12-20）

- `pnpm verify:windows-hardware`：通过；输出 x64 SHA-256 与内嵌 ARM64 驱动校验行。
- `node --test scripts/verify-windows-hardware-integrity.test.mjs`：15/15 通过（覆盖 x64 通过/篡改、metadata/sidecar 篡改、内嵌 ARM64 证据提取与 metadata 一致性、arm64 干净载荷、两个禁用资产、整树拒绝、空 `windows-hardware` 目录、大小写变体、无效/缺失/文件/空根目录、未知架构/选项/多余参数、缺文件）。
- `dotnet publish … -r win-x64` / `-r win-arm64`：均成功；`HardwareSensorProbe.dll`/`.exe` 在 win-arm64 下为 PE `0xaa64`，win-x64 下为 `0x8664`。
- 说明：本机为 Linux，无法执行 Windows ARM64 运行时验证；以下内容依赖 GitHub Actions `windows-11-arm` runner 的 CI/发布验收。

### 5.3 验证限制

- **没有本地 Windows ARM64 运行环境**：ARM64 的真实行为（安装器 `${IsNativeARM64}` 跳过 PawnIO/helper、Go 降级后端与标准指标、直接调用 ARM64 探针返回降级 JSON、Electron ARM64 启动）必须在 GitHub Actions `windows-11-arm`（`.github/workflows/ci.yml` 的 Windows 矩阵、`.github/workflows/release-test.yml` 的 `windows`/`windows-gui`/`headless-windows` 矩阵）上验收；本机只能做静态/单元/交叉构建验证。
- **静态与符号校验边界**：verifier 校验的是固定字节/哈希 + 内嵌 CAB 中 WHCP catalog 的签名者/签发者/根字符串 + catalog 对 ARM64 `PawnIO.sys`（Authenticode 摘要）与 INF（SHA-256）的成员绑定 + 驱动内嵌嵌套 WHCP 签名 OID/签名者字符串；它**不做完整的离线 X.509 链/吊销/时间戳验证**（完整信任由 Windows 驱动安装时的签名校验承担；x64 外层安装器的 Authenticode 由 `release-test.yml` 的 Windows x64 步骤用 `Get-AuthenticodeSignature` 校验）。
- **仅覆盖固定 2.2.0 安装器**：zstd/CAB 提取按 2.2.0 的实际布局（`RCDATA/105/1033`、13 folders/25 files、folder 3）固定；上游发布新版本时需要更新 pin、重新提取/核对并更新测试与文档。
- **不验证真实传感器数值**：`windows-11-arm` 云端 runner 通常没有消费级主板/风扇/GPU/SMART 设备；ARM64 验收只能证明“不安装 PawnIO/helper、不调用 LHM、不崩溃、返回降级状态、标准指标可用”，不能证明 ARM64 上存在内核传感器读数（本 PR 也不宣称支持）。
- **x64 模拟（emulation）路径未作为支持路径**：Windows 11 ARM64 可模拟运行 x64 程序，但 x64 内核驱动不能加载到 ARM64 内核；本产品 ARM64 使用原生 arm64 应用与探针，探针 guard 同时覆盖 `OSArchitecture == Arm64` 的 x64 模拟进程，直接调用也只会降级。
- **NuGet ARM64 LHM 未纳入**：§3.2.2 的 `win-arm64` DLL 仅作为上游事实记录与 SHA-256 固定证据；未随包分发、未在 ARM64 上加载、未写入任何“可工作”声明。

## 6. 未来重新启用 ARM64 内核传感器的条件

满足以下条件后再评估解除 gating（届时更新本文件、verifier 常量/规则与 CI 验收）：

1. 上游 LibreHardwareMonitor 合并 ARM64 CPU/opcode 支持（PR #1945 的后继）并在 GitHub Release 提供 `win-arm64` 应用/LHM DLL，或官方 NuGet ARM64 包经过 `windows-11-arm` 实测且 CPU 组不崩溃；同时 Qualcomm Adreno/NPU 支持（PR #2329 等）状态明确。
2. 在 `windows-11-arm` 上验证：ARM64 探针加载 ARM64 LHM DLL、CPU 组不触发 x86 opcode、至少 CPU 负载/温度与标准指标稳定；`PawnIO 2.2.0` 的 ARM64 驱动可正常安装/加载（复用同一下载包内嵌的 ARM64 集，或更新到更新的官方版本并重新固定证据）。
3. 同步调整：`installer.nsh`（ARM64 允许 PawnIO/helper 安装或按需条件）、Go `WindowsKernelSensorProbingSupported`、`verify-windows-hardware-integrity.mjs`（ARM64 从“禁止 `windows-hardware`”改为校验允许的 ARM64 资产，并固定 LHM ARM64 DLL 哈希）、`verify-windows-desktop-package.mjs`（ARM64 必需清单/禁用规则）、`HardwareSensorProbe/Program.cs` ARM64 guard、测试与文档；重新跑 x64 + ARM64 全量验收。
4. 若上游仍只发布 x64 LHM，则继续保持 ARM64 仅标准指标；PawnIO ARM64 证据继续单独固定，不分发。

## 7. 参考

- PawnIO.Setup releases：<https://github.com/namazso/PawnIO.Setup/releases>（2.2.0 资产：<https://github.com/namazso/PawnIO.Setup/releases/download/2.2.0/PawnIO_setup.exe>）
- PawnIO 源码（2.2.0）：<https://github.com/namazso/PawnIO/tree/2.2.0>；CMake：<https://github.com/namazso/PawnIO/blob/2.2.0/PawnIO/CMakeLists.txt>、<https://github.com/namazso/PawnIO/blob/2.2.0/cmake/FindWdk.cmake>、<https://github.com/namazso/PawnIO/blob/2.2.0/PawnIO/src/msrmrs.cpp>
- PawnIO.Setup issue #11：<https://github.com/namazso/PawnIO.Setup/issues/11>
- LibreHardwareMonitor releases：<https://github.com/LibreHardwareMonitor/LibreHardwareMonitor/releases>；v0.9.6：<https://github.com/LibreHardwareMonitor/LibreHardwareMonitor/releases/tag/v0.9.6>；commit：<https://github.com/LibreHardwareMonitor/LibreHardwareMonitor/commit/3d331e3370efb858411f19511373eff65a218701>
- LHM v0.9.6 源码：<https://github.com/LibreHardwareMonitor/LibreHardwareMonitor/blob/v0.9.6/LibreHardwareMonitorLib/Hardware/OpCode.cs>、<https://github.com/LibreHardwareMonitor/LibreHardwareMonitor/blob/v0.9.6/LibreHardwareMonitorLib/Hardware/Cpu/CpuId.cs>、<https://github.com/LibreHardwareMonitor/LibreHardwareMonitor/blob/v0.9.6/LibreHardwareMonitorLib/Hardware/Cpu/CpuGroup.cs>、<https://github.com/LibreHardwareMonitor/LibreHardwareMonitor/blob/v0.9.6/LibreHardwareMonitorLib/Hardware/Cpu/GenericCpu.cs>、<https://github.com/LibreHardwareMonitor/LibreHardwareMonitor/blob/v0.9.6/LibreHardwareMonitorLib/Hardware/Computer.cs>、<https://github.com/LibreHardwareMonitor/LibreHardwareMonitor/blob/v0.9.6/.github/workflows/master.yml>
- LHM PR/issue：#1939、#1941、#1945、#1162、#1940、#2329、#1728、#1373（链接见 §3.2.3 表）
- NuGet：<https://www.nuget.org/packages/LibreHardwareMonitorLib/0.9.6>；包直链：<https://api.nuget.org/v3-flatcontainer/librehardwaremonitorlib/0.9.6/librehardwaremonitorlib.0.9.6.nupkg>
- 本仓库实现：`agents/windows-hardware/README.md`、`agents/windows-hardware/pawnio/PawnIO_setup.exe.source.json`、`scripts/verify-windows-hardware-integrity.mjs`、`scripts/verify-windows-hardware-integrity.test.mjs`、`tools/HardwareSensorProbe/Program.cs`、`apps/desktop/build/installer.nsh`、`scripts/verify-windows-desktop-package.mjs`、`scripts/verify-windows-installer-config.mjs`、`agents/internal/collector/collector.go`
