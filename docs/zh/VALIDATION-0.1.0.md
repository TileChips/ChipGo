# ChipGO v0.1.0 验收

<!-- chipgo-channel: public -->

| 平台 | 安装包 | 首次启动环境 |
| --- | --- | --- |
| Windows 11 x64 | `ChipGO-0.1.0-windows-x64-online.exe` | Docker Desktop（原 EXE 使用 WSL2） |
| Ubuntu 26.04 LTS Desktop x64 | `ChipGO-0.1.0-linux-x64-online.deb` | rootless Docker |
| macOS（Apple Silicon） | `ChipGO-0.1.0-macOS-arm64.dmg` | Docker Desktop |

### 文件校验

[发行页](https://github.com/TileChips/ChipGO/releases/tag/v0.1.0)的 Assets 列表显示每个安装包的校验值。一行安装命令使用 v0.1.0 专用的 Ed25519 公钥验证发行清单，随后检查安装包大小和 SHA-256。工具链组件使用独立的签名清单。macOS 应用使用临时签名，未经 Apple 公证。Windows 和 Ubuntu 安装包未做平台签名。

### 测试范围

macOS 与 Linux 环境合计覆盖 300 项引擎测试。macOS 上适用的 73 项界面测试、39 项 Docker 集成测试和 4 项后端测试均通过。端到端测试覆盖 Nangate45、SKY130HD、GF180MCU-C 和 SSH 流程。这些结果来自源码回归，未覆盖三个平台的全新设备安装和跨版本升级。
