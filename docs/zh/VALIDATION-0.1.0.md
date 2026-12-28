# ChipGO v0.1.0 验证范围

<!-- chipgo-channel: public -->

| 环境 | 已验证范围 |
| --- | --- |
| macOS Apple Silicon | 隔离安装和启动、组件与 Python 校验、中英文设置、运行环境自检 |
| Docker Desktop，Linux amd64 | 按摘要拉取、本地构建、重启复用和镜像切换 |
| EDA | 外部工程仿真、ORFS 实现与 GDSII 导出 |

验证使用本地临时签名的 DMG。拉取时复用了本机已有的镜像层。空镜像存储、断网和 Docker 停机由模拟测试覆盖。

验证范围不含 Windows、Ubuntu、全新环境的完整下载与在线升级、Developer ID 签名和 Apple 公证。

[安装包校验](RELEASING.md) · [版本变更](CHANGELOG.md)
