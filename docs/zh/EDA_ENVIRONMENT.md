# EDA 环境

ChipGO v0.1.0 的三个桌面平台共用按摘要锁定的 ORFS 实现与仿真镜像。默认流程使用 Nangate45 typical 和 FreePDK45 规则，包含 Yosys、OpenROAD、OpenSTA、KLayout，以及功能与功耗验证所需的 Icarus Verilog 和 Verilator。[流程与工艺](FLOW_ADAPTERS.md)

[按项目选择 ORFS 工具链](TOOLCHAIN_PROFILES.md)

## 安装与自检

安装桌面应用后联网启动，按照界面提示完成对应平台的托管环境配置。在 **工作台 → 配置 → 运行环境自检** 检查工具镜像及验证组件，再在设置中配置模型服务和凭据。三个平台都可使用内置的 PicoRV32 示例或打开自己的项目。内置示例位于各平台应用配置目录的 `workspaces/PicoRV32`。[安装步骤](../../README.zh.md#安装) · [安装包与校验值](VALIDATION-0.1.0.md)

<a name="windows-local-eda"></a>

### Windows 11 x64

- **安装**。校验后运行在线 EXE，再从「开始」菜单打开应用。未使用 Authenticode 签名的 EXE 可能显示未知发布者。
- **首次启动**。启用硬件虚拟化。按提示启用 WSL2 并配置托管发行版。系统如要求重启，重启后重新打开应用。
- **执行与项目**。EDA 工具在 WSL2 内运行。项目可使用 Windows 上可访问且能挂载到该环境的目录。

<a name="ubuntu-local-eda"></a>

### Ubuntu 26.04 LTS Desktop x64

- **安装**。校验后用 APT 安装在线 DEB，再从应用程序菜单打开。APT 会提示授权安装。
- **首次启动**。按提示授权安装系统依赖。应用为桌面用户启动专用的 rootless Docker 服务并配置固定工具链。
- **执行与项目**。EDA 容器通过专用用户套接字运行。项目可使用当前用户可读写的本机目录。

<a name="macos-manual-eda"></a>
<a name="macos-local-eda"></a>

### macOS Apple Silicon

- **安装**。校验并打开 DMG，将应用拖入「应用程序」后打开。应用包使用 ad hoc 签名，如 macOS 要求批准，按系统提示处理。[Apple 的打开应用说明](https://support.apple.com/zh-cn/102445)
- **首次启动**。应用自动下载并配置 Lima 和 Ubuntu 虚拟机，通过 Rosetta 运行 Linux amd64 镜像，并运行 doctor。默认虚拟机配置为 12 GiB 内存和 72 GiB 虚拟磁盘。下载失败后可恢复网络并重新打开应用。
- **执行与项目**。EDA 容器在虚拟机内运行。可用已挂载的 `~/ChipGO-Projects`，内置示例位于默认配置目录的 `workspaces/PicoRV32`。

## 源码与自管工具链

源码开发使用 Node.js 24.24.0 与 Python 3.11+。在可运行 Linux amd64 容器的 EDA 执行环境中，从仓库根目录运行以下命令。Windows 可在配置好的 WSL2 中执行，Ubuntu 可使用本机 Docker，macOS 可通过 Linux 虚拟机或支持 Linux amd64 容器的 Docker 环境执行。安装包使用上一节的托管流程。

```bash
docker pull --platform linux/amd64 docker.io/ericyexuanzhe/chipmind-toolchain@sha256:ee88641037a1c8e3403203bdca2b6256bf44a7957fa26719c8463ba638d76f9d
docker pull --platform linux/amd64 docker.io/ericyexuanzhe/chipmind-toolchain@sha256:155a324ef9cbf030c0eaa8aa6fdbf0c212df0bc10dabdcdb4e3703161a68fb19
docker tag docker.io/ericyexuanzhe/chipmind-toolchain@sha256:155a324ef9cbf030c0eaa8aa6fdbf0c212df0bc10dabdcdb4e3703161a68fb19 chipmind/orfs-simulation:v2
python3 desktop/eda/doctor.py --managed-setup
```

仿真镜像包含支持 HDL 延时与 C++ 驱动的 Verilator 5.040，以及 Icarus Verilog 和 vvp 13.0。请按摘要拉取已发布的镜像。使用 `toolchain/simulation.Dockerfile` 自行构建可能产生不同的摘要。

自管环境需要固定的 KLayout 构建才能执行独立 LVS。若组件安装在运行器的默认位置之外，将 `CHIPGO_KLAYOUT_ROOT` 指向已校验组件。使用 `eda_preflight` 检查实际执行环境。[KLayout 构建](../../toolchain/klayout/README.md) · [本地 API](AGENT_API.md) · [SSH 后端](SSH_BACKEND.md)

## 验收与交付

确认任务后提交实现配置，或提交 RTL、时钟和 SDC。采用固定芯片边界时，应同时设置 `DIE_AREA` 和 `CORE_AREA`。流程交付 GDSII、DEF、ODB、网表、SDC 与 SPEF，独立验收检查文件身份、顶层接口、实际约束、时序、布线 DRC、GDS DRC 和 LVS。功能与物理验收另外执行冻结测试台的 RTL 及布线后门级仿真。

LVS 从封存 ODB 与固定工艺库生成参考 CDL，读取 KLayout 比较数据库并核对顶层和电路匹配。Nangate45 的 FreePDK45 结果用于研究级验收，制造签核应使用目标晶圆厂认可的流程。[验收策略](REPAIR_POLICY.md)
