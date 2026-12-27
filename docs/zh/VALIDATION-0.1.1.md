# ChipGO v0.1.1 验收记录

<!-- chipgo-channel: public -->

本记录用于候选版验收。当前仅验证 Apple Silicon macOS。Windows 和 Ubuntu 尚待独立验收。

- 检查 `ChipGO-0.1.1-macOS-arm64.dmg` 的校验和、应用签名、组件清单和内置 Python。在独立目录启动，保留已安装的应用、工作区与会话。
- 使用 Docker Desktop 的 Linux 容器。检查首次启动、再次启动、切换镜像来源、五项环境自检和中英文设置页。分别记录 Docker 缓存及网络条件。
- 对同一外部设计使用相同配置验证仿真和 GDSII 输出。实验数据留在源码目录外。
- 公开发布前使用 Developer ID 签名并完成 Apple 公证。在新环境验证安装和更新。仅上传安装包，将签名清单嵌入发行说明。本地临时签名包仅供测试。
