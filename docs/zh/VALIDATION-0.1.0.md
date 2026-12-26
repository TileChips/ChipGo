# ChipGO v0.1.0 验收

<!-- chipgo-channel: public -->

| 平台 | 安装包 | 首次启动环境 |
| --- | --- | --- |
| Windows 11 x64 | `ChipGO-0.1.0-windows-x64-online.exe` | Docker Desktop（Linux 容器） |
| Ubuntu 26.04 LTS Desktop x64 | `ChipGO-0.1.0-linux-x64-online.deb` | rootless Docker |
| macOS（Apple Silicon） | `ChipGO-0.1.0-macOS-arm64.dmg` | Docker Desktop |

## 升级与回归

- 应用版本保持 `0.1.0`。DeepSeek Harness 使用 `0.4.0-alpha.1`。在干净目录按锁文件安装，核对依赖、客户端适配摘要和打包后的运行文件。
- macOS 在隔离配置中运行源码检查、历史兼容性测试和 39 项 Docker 集成测试。界面回归覆盖中英文、明暗主题、窄屏抽屉、侧栏动画、设置、项目与会话管理、版图浏览和审批。
- 在隔离测试副本中，用旧版创建两个项目及各自的对话。升级后检查会话归属和历史消息，继续其中一段对话，重启后核对两段记录，并用升级前的快照验证回退。
- 界面测试检查空对话首页、中英文提示词模板、个人模板重启后保留、消息宽度、输入框渐变和工作台布局。
- Linux 容器内的引擎测试覆盖工具调用、内存限制、日志解析和物理验证。使用 Chip-Agent-Bench 的同一工程、RTL、约束与验证负载对比优化前后的 ORFS 流程。三轮对照中，单任务同时运行的容器峰值由 3 降至 2，时序指标一致，DRC 违规为 0，LVS 通过。此结果仅适用于该工程和测试环境。
- Windows 安装器测试覆盖长路径、已锁定的会话文件、备份冲突和恢复标记校验。使用隔离数据测试，未在用户的正式配置上执行升级或回滚。

## 下载与校验

请从[发行页](https://github.com/TileChips/ChipGO/releases/tag/v0.1.0)获取安装包。安装命令校验发行说明中内嵌的 Ed25519 签名清单，以及安装包的大小和 SHA-256 摘要。macOS 使用临时签名，未经 Apple 公证。Windows 和 Ubuntu 安装包没有平台签名。

本轮在 macOS 本机构建安装包，使用 GitHub Actions 构建 Windows 和 Ubuntu 安装包。Windows 和 Linux 的 CI 检查不涵盖两台全新桌面设备上的安装与首次启动。
