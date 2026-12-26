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
- Linux 环境中的引擎测试和补充 LVS 测试合计覆盖 302 项。另用 ChipMind-Bench 的独立工程验证从 RTL 到 GDS 的流程及签核结果。
- Windows 安装器测试覆盖长路径、已锁定的会话文件、备份冲突和恢复标记校验。使用隔离数据测试，未在用户的正式配置上执行升级或回滚。

## 下载与校验

请从[发行页](https://github.com/TileChips/ChipGO/releases/tag/v0.1.0)获取安装包。安装命令校验发行说明中内嵌的 Ed25519 签名清单，以及安装包的大小和 SHA-256 摘要。macOS 使用临时签名，未经 Apple 公证。Windows 和 Ubuntu 安装包没有平台签名。

同版本重新发布不会触发应用内更新提示。请先备份项目、会话及报告，退出应用，再按[安装指南](https://github.com/TileChips/ChipGO/blob/main/README.zh.md#安装)重新安装。以上记录仅覆盖列出的环境和用例。
