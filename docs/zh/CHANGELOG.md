# 当前版本

## ChipGO v0.1.1

- 首次启动可选择从 Docker Hub 拉取锁定镜像，或使用内置 Dockerfile 在本地构建。通过验证后，后续启动复用该镜像。
- 在「通用设置 → 运行环境」查看 Docker 资源和镜像标识，运行快速检查或完整自检，调整并行任务上限和预留内存。镜像切换在下次启动时执行。
- 桌面端内置 Python，精简了重复依赖和调试文件。启动画面会先显示，运行组件仍需通过完整性校验。首页晶圆动画在空闲时暂停，指针交互时恢复。

[安装与自检](EDA_ENVIRONMENT.md) · [验收状态](VALIDATION-0.1.1.md)

## ChipGO v0.1.0

- 本次构建将 DeepSeek Harness 升级至 `0.4.0-alpha.1`，沿用 ChipGO 的项目工作台、工具权限与 EDA 流程。
- 修复小窗口高缩放时设置导航与标题重叠的问题。重新打开项目时兼容新旧两种工作区记录。
- Windows 安装器会补齐首次解压时可能因目录层级过深而遗漏的文件。

### 桌面发行

| 平台 | 安装包 | 首次启动配置 |
| --- | --- | --- |
| Windows 11 x64 | `ChipGO-0.1.0-windows-x64-online.exe` | Docker Desktop（Linux 容器） |
| Ubuntu 26.04 LTS Desktop x64 | `ChipGO-0.1.0-linux-x64-online.deb` | 本机 Docker 或自动配置 rootless Docker |
| macOS Apple Silicon | `ChipGO-0.1.0-macOS-arm64.dmg` | Docker Desktop（Linux 容器） |

安装指南提供三个平台的一行安装命令和手动安装步骤。可从发行页下载三个安装包并核对对应的完整性信息。[中文安装](../../README.zh.md#安装) · [安装包和验收](VALIDATION-0.1.0.md)

### 设计与验证

- 主智能体可委派最多三个子智能体并行分析时序、物理验证、RTL 和 PPA。子智能体仅有只读权限，修改与验收由主智能体统一执行。
- 从已验证的检查点启动优化实验，比较多轮结果。注册流程可提供优化参数、工具报告和版图视图。
- 支持按项目选择 ORFS 工具链。内置仿真工具升级至 Verilator 5.040 和 Icarus Verilog 13.0。
- LVS 支持同时比对多种 SRAM 宏，并在签核产物中保存拓扑证据。
- Docker 镜像身份校验兼容经典镜像存储和 containerd 镜像存储，并核对固定摘要。
