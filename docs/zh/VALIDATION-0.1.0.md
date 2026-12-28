# ChipGO v0.1.0 验证范围

<!-- chipgo-channel: public -->

| 环境 | 回归范围 |
| --- | --- |
| 设计决策 | 隔离测试覆盖检查点选择、并行调度、提前停止、布线数据可比性、时序路径归因和历史实验检索 |
| macOS Apple Silicon | 桌面应用启动与重启、组件校验、Docker 配置与环境诊断 |
| Windows x64 | 桌面界面、PDF 正文提取、ORFS 阶段快照的 Linux 路径与 Docker Desktop 执行 |
| Ubuntu x64 | 在托管 Linux 环境检查桌面应用和 DEB，在 WSL 2 中运行 Docker 流程及界面测试 |
| 工作台 | 中英文、深浅主题、缩放与侧栏过渡、会话改名、归档和恢复 |
| EDA | Icarus Verilog 和 Verilator 仿真，Nangate45、SKY130 HD 与 GF180 的 ORFS 七阶段流程和独立验证 |

测试使用隔离的数据目录。Linux 测试覆盖 Ubuntu 26.04 托管运行器和 WSL 2 中的 Ubuntu，未覆盖独立 Ubuntu 工作站的全新安装。Docker 拉取镜像时可能复用缓存层。空镜像存储、断网和 Docker 停机由模拟测试覆盖。

macOS 应用使用临时签名，未经 Apple 公证。Windows 和 Ubuntu 安装包没有平台签名。一键安装脚本会验证发行清单的 Ed25519 签名，并核对下载文件的大小和 SHA-256 摘要。

[安装包校验](RELEASING.md) · [版本变更](CHANGELOG.md)
