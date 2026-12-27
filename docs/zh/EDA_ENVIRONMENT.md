# EDA 环境

ChipGO v0.1.0 的三个桌面平台共用按摘要锁定的 ORFS 实现与仿真镜像。默认流程使用 Nangate45 typical 和 FreePDK45 规则，包含 Yosys、OpenROAD、OpenSTA、KLayout，以及功能与功耗验证所需的 Icarus Verilog 和 Verilator。[流程与工艺](FLOW_ADAPTERS.md)

[按项目选择 ORFS 工具链](TOOLCHAIN_PROFILES.md)

## 安装与自检

安装桌面应用后联网启动，按照界面提示完成对应平台的托管环境配置。在 **工作台 → 配置 → 运行环境自检** 检查工具镜像及验证组件，再在设置中配置模型服务和凭据。三个平台都可使用内置的 PicoRV32 示例或打开自己的项目。内置示例位于各平台应用配置目录的 `workspaces/PicoRV32`。[安装步骤](../../README.zh.md#安装) · [安装包与校验值](VALIDATION-0.1.0.md)

ChipGO 通过本机 Docker 运行 Linux amd64 容器。macOS 和 Windows 使用 Docker Desktop 自带的 Linux 后端，不再单独创建 Lima 实例或导入 ChipGO 专用 WSL 发行版。Docker Desktop 仍需要系统虚拟化支持，首次使用须由用户确认许可和系统权限。仅受信的控制容器可访问 Docker 套接字。请使用可信的应用和镜像，并确保 Docker 可共享应用数据目录及项目目录。

### 本机容器的生命周期

镜像下载到本机后，ChipGO 按需启动容器。同一引擎的短时检查可共用一个控制器。单个本机 ORFS 任务在连续实现阶段通常使用一个控制器和一个工具容器。工具容器仅在同一次尝试内复用，任务结束、失败或空闲超时后自动回收。

不同项目、重试、用户命令和独立验证保留各自的执行边界。仿真、签核和版图导出可能另外启动短时容器。Docker 无法复用容器时，ChipGO 可为后续阶段单独启动容器。打开版图时按需加载预览，选择交互模式或定位对象时再加载所需几何数据。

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
- **首次启动**。应用会检测、安装或启动 Docker Desktop，再拉取并校验固定版本的工具镜像。首次使用请按系统提示授权。
- **执行与项目**。选择 Docker Desktop 可共享的本地目录，例如 `~/ChipGO-Projects`。

## 源码与自管工具链

源码开发使用 Node.js 24.24.0 与 Python 3.11+。在 `desktop/` 运行 `npm run toolchain:check` 即可自动配置并验证本机 Docker。若使用独立 Linux 环境，可从仓库根目录手动检查镜像。

在 Windows 11 x64 上构建两个安装包时，请先安装 Git、Node.js 24.24.0、Python 和 Docker Desktop，切换到 Linux 容器。在仓库根目录用 PowerShell 运行 `./desktop/scripts/build-windows-ubuntu.ps1`。脚本只使用当前 HEAD，分别在 Windows 和隔离的 Ubuntu 26.04 容器内构建，输出到新的 `desktop/.runtime/release-*/installers/`，不会上传。

```bash
docker pull --platform linux/amd64 docker.io/ericyexuanzhe/chipgo-toolchain@sha256:ee88641037a1c8e3403203bdca2b6256bf44a7957fa26719c8463ba638d76f9d
docker pull --platform linux/amd64 docker.io/ericyexuanzhe/chipgo-toolchain@sha256:155a324ef9cbf030c0eaa8aa6fdbf0c212df0bc10dabdcdb4e3703161a68fb19
docker tag docker.io/ericyexuanzhe/chipgo-toolchain@sha256:155a324ef9cbf030c0eaa8aa6fdbf0c212df0bc10dabdcdb4e3703161a68fb19 chipgo/orfs-simulation:v2
python3 engine/chipgo_engine/doctor.py --managed-setup
```

仿真镜像包含支持 HDL 延时与 C++ 驱动的 Verilator 5.040，以及 Icarus Verilog 和 vvp 13.0。请按摘要拉取已发布的镜像。使用 `toolchain/simulation.Dockerfile` 自行构建可能产生不同的摘要。

自管环境需要固定的 KLayout 构建才能执行独立 LVS。若组件安装在运行器的默认位置之外，将 `CHIPGO_KLAYOUT_ROOT` 指向已校验组件。使用 `eda_preflight` 检查实际执行环境。[KLayout 构建](../../toolchain/klayout/README.md) · [本地 API](AGENT_API.md) · [SSH 后端](SSH_BACKEND.md)

## 验收与交付

确认任务后提交实现配置，或提交 RTL、时钟和 SDC。采用固定芯片边界时，应同时设置 `DIE_AREA` 和 `CORE_AREA`。流程交付 GDSII、DEF、ODB、网表、SDC 与 SPEF，独立验收检查文件身份、顶层接口、实际约束、时序、布线 DRC、GDS DRC 和 LVS。功能与物理验收另外执行冻结测试台的 RTL 及布线后门级仿真。

LVS 从封存 ODB 与固定工艺库生成参考 CDL，读取 KLayout 比较数据库并核对顶层和电路匹配。Nangate45 的 FreePDK45 结果用于研究级验收，制造签核应使用目标晶圆厂认可的流程。[验收策略](REPAIR_POLICY.md)
