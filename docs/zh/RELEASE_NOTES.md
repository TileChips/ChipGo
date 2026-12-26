## ChipGO v0.1.0

### 本次更新

- **项目与会话**　DeepSeek Harness 升级至 `0.4.0-alpha.1`。可重新打开已有项目、继续原有对话，并沿用 ChipGO 的工作台、智能体模式与工具权限。
- **桌面布局**　修复高缩放下设置导航遮挡标题的问题。小窗口工作台的左右留白保持一致，侧栏收起后仍会高亮当前视图。
- **本机 EDA 工具**　Windows、macOS 与 Ubuntu 共用按摘要锁定的 Linux 镜像。ChipGO 启动时检查 Docker，兼容经典镜像存储和 containerd 镜像存储。工作台继续支持 SSH 远程执行。
- **Windows 安装**　修复临时解压路径过长可能导致部分文件遗漏的问题。

### 安装与验证

请参阅[安装指南](https://github.com/TileChips/ChipGO/blob/main/README.zh.md#安装)。**已安装 v0.1.0 的用户**请保存工作，备份项目和会话，退出 ChipGO 后重新运行安装程序。本次构建沿用原版本号，应用内不会弹出更新提示。

一行安装命令会验证发行清单的签名、安装包大小及 SHA-256 摘要。macOS 应用采用临时签名，未经 Apple 公证。Windows 和 Ubuntu 安装包未做平台签名。
