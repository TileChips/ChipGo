# 当前版本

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
