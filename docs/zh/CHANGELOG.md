# 当前版本

## ChipGO v0.1.0

### 桌面发行

| 平台 | 安装包 | 首次启动配置 |
| --- | --- | --- |
| Windows 11 x64 | `ChipGO-0.1.0-windows-x64-online.exe` | 配置托管 WSL2、下载固定工具链并验证 |
| Ubuntu 26.04 LTS Desktop x64 | `ChipGO-0.1.0-linux-x64-online.deb` | 配置 rootless Docker、下载固定工具链并验证 |
| macOS Apple Silicon | `ChipGO-0.1.0-macOS-arm64.dmg` | 配置 Lima 与 Rosetta、下载固定工具链并验证 |

安装指南提供三个平台的一行安装命令和手动安装步骤。可从发行页下载三个安装包并核对对应的完整性信息。[中文安装](../../README.zh.md#安装) · [安装包和验收](VALIDATION-0.1.0.md)

### 设计与验证

- 主智能体可委派最多三个子智能体并行分析时序、物理验证、RTL 和 PPA。子智能体仅有只读权限，修改与验收由主智能体统一执行。
- 从已验证的检查点启动优化实验，比较多轮结果。注册流程可提供优化参数、工具报告和版图视图。
- 支持按项目选择 ORFS 工具链。内置仿真工具升级至 Verilator 5.040 和 Icarus Verilog 13.0。
- LVS 支持同时比对多种 SRAM 宏，并在签核产物中保存拓扑证据。
- 新环境通过 Doctor 后，桌面应用会清理被替换的托管镜像。镜像被容器占用时将在后续启动时重试。
