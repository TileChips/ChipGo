# EDA 环境

三个桌面平台共用一个按摘要锁定的 Linux 镜像。默认流程使用 Nangate45 typical 和 FreePDK45 规则。[流程与工艺](FLOW_ADAPTERS.md)

[按项目选择 ORFS 工具链](TOOLCHAIN_PROFILES.md)

## 安装与自检

安装桌面应用后联网启动，按照界面提示完成对应平台的托管环境配置。在 **工作台 → 配置 → 运行环境自检** 检查工具镜像及验证组件，再在设置中配置模型服务和凭据。三个平台都可使用内置的 PicoRV32 示例或打开自己的项目。内置示例位于各平台应用配置目录的 `workspaces/PicoRV32`。[安装步骤](../../README.zh.md#安装) · [安装包与校验值](VALIDATION-0.1.0.md)

### 本机执行方式

安装版使用内置的 Python 3.12 运行引擎，源码版使用本机 Python 3.11+。Docker 在 Linux 容器中运行 Yosys、OpenROAD、OpenSTA、KLayout、Verilator 和 Icarus Verilog。容器不挂载 Docker 套接字。请确保 Docker 可访问应用数据目录和项目目录。

[Dockerfile](../../toolchain/Dockerfile) 直接使用上游 ORFS 的工具和工艺库，只额外编译两套仿真器。一次实现尝试可以复用同一工具容器。仿真、独立验收和不同项目按需启动隔离容器，共用同一镜像。

桌面安装版首次启动会提供「从 Docker Hub 拉取」和「本地构建」。拉取使用 [chipgo/chipgo-toolchain](https://hub.docker.com/r/chipgo/chipgo-toolchain) 的固定摘要，本地构建只传入内置 Dockerfile。首次构建仍需下载上游依赖。检查通过后会记住选择。在「通用设置 → 运行环境」可预约下次启动时重新拉取或构建。失败时可重试、改选来源，或退出后重新打开应用复用上次通过验证的镜像。也可以退出应用，再用 `--choose-image` 启动。macOS 可用 `open -a ChipGO --args --choose-image`。已有运行清单优先，自动化可通过 `CHIPGO_EDA_IMAGE_SOURCE=pull` 或 `build` 指定来源。

「快速检查」只读取 Docker 的平台、资源容量和镜像标识，不启动容器。「完整自检」调用工作台的环境检查。并行任务上限和预留内存作用于本机 EDA 任务，实际可用资源仍受 Docker 限制。保存后等当前任务结束再重启。清理界面缓存仅影响当前配置的浏览器缓存，保留镜像、工程和会话。

在源码根目录用 `npm run runtime -- pull` 或 `npm run runtime -- build` 切换镜像。三套工艺自检通过后，脚本写入 `desktop/.runtime/eda-runtime.json`。选定镜像缺失或校验失败时停止启动。SSH 目标独立配置。[构建与离线导入](../../toolchain/README.md)


<a name="windows-local-eda"></a>

### Windows 11 x64

- **安装**。校验后运行在线 EXE，再从「开始」菜单打开应用。未使用 Authenticode 签名的 EXE 可能显示未知发布者。
- **首次启动**。ChipGO 会检测并按需安装、启动 Docker Desktop。使用 Linux 容器模式，按提示授权。如系统要求重启，请重启后重新打开 ChipGO。
- **执行与项目**。请使用 Docker Desktop 可访问的本地盘符路径。

<a name="ubuntu-local-eda"></a>

### Ubuntu 26.04 LTS Desktop x64

- **安装**。校验后用 APT 安装在线 DEB，再从应用程序菜单打开。APT 会提示授权安装。
- **首次启动**。优先使用现有 Docker。若不可用，按提示授权安装依赖，应用会配置当前用户的 rootless Docker。
- **执行与项目**。使用有读写权限的本地项目目录。

<a name="macos-manual-eda"></a>
<a name="macos-local-eda"></a>

### macOS Apple Silicon

- **安装**。校验并打开 DMG，将应用拖入「应用程序」后打开。应用包使用 ad hoc 签名，如 macOS 要求批准，按系统提示处理。[Apple 的打开应用说明](https://support.apple.com/zh-cn/102445)
- **首次启动**。应用会检测、安装或启动 Docker Desktop，再准备并校验工具镜像。首次使用请按系统提示授权。
- **执行与项目**。选择 Docker Desktop 可共享的本地目录，例如 `~/ChipGO-Projects`。

## 源码与自管工具链

源码开发使用 Node.js 24.24.0 和 Python 3.11+。在仓库根目录执行以下命令，准备本机 Docker 并检查三套工艺。

在 Windows 11 x64 上构建两个安装包时，请先安装 Git、Node.js 24.24.0、Python 和 Docker Desktop，切换到 Linux 容器。在仓库根目录用 PowerShell 运行 `./desktop/scripts/build-windows-ubuntu.ps1`。脚本只使用当前 HEAD，分别在 Windows 和隔离的 Ubuntu 26.04 容器内构建，输出到新的 `desktop/.runtime/release-*/installers/`，不会上传。

```bash
npm run setup
npm run doctor
```

[本地 API](AGENT_API.md) · [SSH 后端](SSH_BACKEND.md)

## 验收与交付

确认任务后提交实现配置，或提交 RTL、时钟和 SDC。采用固定芯片边界时，应同时设置 `DIE_AREA` 和 `CORE_AREA`。流程交付 GDSII、DEF、ODB、网表、SDC 与 SPEF，独立验收检查文件身份、顶层接口、实际约束、时序、布线 DRC、GDS DRC 和 LVS。功能与物理验收另外执行冻结测试台的 RTL 及布线后门级仿真。

LVS 从封存 ODB 与固定工艺库生成参考 CDL，读取 KLayout 比较数据库并核对顶层和电路匹配。Nangate45 的 FreePDK45 结果用于研究级验收，制造签核应使用目标晶圆厂认可的流程。[验收策略](REPAIR_POLICY.md)
