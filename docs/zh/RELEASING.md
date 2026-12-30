# 安装包校验与升级

[安装桌面应用](../../README.zh.md#安装) · [发行说明](RELEASE_NOTES.md) · [验证范围](VALIDATION-0.1.1.md)

<a id="verify-downloads"></a>

## 校验下载

从 [GitHub Releases](https://github.com/TileChips/ChipGO/releases/latest) 获取安装包。手动安装前，将下列命令中的文件名替换为实际下载的文件名，核对输出与对应附件的 SHA-256。摘要不一致时停止安装。

| 平台 | 校验命令 |
| --- | --- |
| macOS Apple Silicon | `shasum -a 256 ChipGO.dmg` |
| Ubuntu 26.04 LTS Desktop x64 | `sha256sum ChipGO.deb` |
| Windows 11 x64（PowerShell） | `Get-FileHash -Algorithm SHA256 -LiteralPath .\ChipGO.exe` |

一键安装脚本先校验下载器，再验证发行说明内嵌清单的 Ed25519 签名、安装包大小及 SHA-256。macOS 还检查应用签名。可在可信源码中核对[引导文件摘要](../../toolchain/bootstrap.sha256)。

## 升级

结束活动任务，备份工程、会话与报告并退出应用。重新运行安装命令，或在原路径安装新版本。启动后执行[完整环境自检](EDA_ENVIRONMENT.md)，确认可以打开已有工程和会话。保留独立的源码版数据目录。

如果对话绑定了旧版 EDA 引擎，仍可在工作台查看原始运行记录。要使用当前引擎运行工具，请在同一项目中新建对话。请保留旧引擎目录，供 ChipGO 校验历史记录。

## 发布要求

1. 以 [Desktop 版本](../../desktop/package.json) 为准，同步锁文件、两种语言的版本变更、发行说明和验证范围。版本与通道必须通过[发布校验](../../desktop/scripts/release-source.mjs)。`publishedVersion` 与手动下载链接仅指向已验证可下载的安装包。[镜像版本](../../toolchain/README.md#maintain-the-release)独立维护。
2. 公开源码必须与已批准并合并的审核提交具有相同的 Git 树。`CHIPGO_PRIVATE_REPOSITORY` 指向审核仓库。构建协作者加密安装包时，请将它保存为同名的 Actions Secret，让 GitHub 在日志中隐藏仓库名。该密钥优先于仓库变量。用 `node desktop/scripts/export-reviewed-source.mjs <commit> <output.tar>` 从仓库根目录导出完整提交。发布标签必须指向待发布提交。
3. 分别在目标平台验证安装、升级、组件组合、会话恢复和 EDA 自检。macOS 公开包在 Apple Silicon 签名主机上从 `desktop/` 执行 `npm run dist:macos:release`，需配置 `CSC_NAME` 和 Apple 公证凭据。`npm run dist:macos:arm64` 只用于本机测试。
4. 通过[发布脚本](../../desktop/scripts/publish-local.mjs)校验安装包、签名清单和镜像仓库。公开与协作发行的附件均只包含 EXE、DEB 和 DMG，签名清单嵌入发行说明。内部测试报告和签名密钥留在发布环境。
