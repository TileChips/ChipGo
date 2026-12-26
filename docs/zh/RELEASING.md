# ChipGO 安装包校验与升级

从 [ChipGO v0.1.0 发行页](https://github.com/TileChips/ChipGO/releases/tag/v0.1.0) 下载适用于 Ubuntu 26.04 LTS Desktop x64、Apple Silicon macOS 或 Windows 11 x64 的安装包。

<a name="verify-downloads"></a>

## 校验下载

发行附件只保留三个平台的安装包。GitHub 在 Assets 列表中显示每个文件的校验值，签名清单内嵌在发行说明中。

| 平台 | 手动校验 SHA-256 | 校验依据 |
| --- | --- | --- |
| Windows 11 x64 | `Get-FileHash -Algorithm SHA256 -LiteralPath <安装包>` | GitHub 在 Assets 中显示的 EXE 校验值 |
| Ubuntu 26.04 LTS Desktop x64 | `sha256sum <安装包>` | GitHub 在 Assets 中显示的 DEB 校验值 |
| macOS Apple Silicon | `shasum -a 256 <安装包>` | GitHub 在 Assets 中显示的 DMG 校验值 |

三个平台的一行安装命令均校验发行说明内嵌清单的 Ed25519 签名、安装包大小和 SHA-256。macOS 还会校验应用包签名。首次工具链配置会检查签名启动组件和固定镜像的摘要。[安装包及验收记录](VALIDATION-0.1.0.md)

<a name="upgrade-and-qualification"></a>

## 升级与验收

结束活动运行并备份工程、会话和报告。Windows 运行安装器更新已注册的安装目录，Ubuntu 通过 APT 原位升级，macOS 退出应用后重新运行一行安装命令或替换「应用程序」中的应用包。

三个平台升级后均应运行环境自检，并确认保存的工程和会话仍可打开。涉及安装或升级的贡献应记录目标平台、实测结果及观察到的限制。[EDA 环境](EDA_ENVIRONMENT.md) · [贡献指南（英文）](../CONTRIBUTING.md)

如果已安装 v0.1.0，请保存工作，备份项目和会话，退出 ChipGO，再运行一次安装命令。本次构建沿用相同版本号，应用内不会弹出更新提示。

## 准备新版本

公开源码应从已审查的完整提交导出，使用 `node desktop/scripts/export-reviewed-source.mjs <commit> <output.tar>`。仅在组织仓库创建对应版本的标签。发布前核对授权、维护者身份与镜像归属。macOS 应用采用临时签名，未经 Apple 公证。Windows 与 Ubuntu 安装包通过发行说明中的签名清单验证。

一行命令从 `main` 分支获取安装脚本。脚本从指定提交下载辅助程序并校验其 SHA-256，再由辅助程序查询最新稳定版。需要时，脚本会下载并校验临时 Node.js 运行环境。若 GitHub API 返回 403 或 429，脚本改从最新发行页读取签名清单，仍会校验签名、大小和 SHA-256。执行前可从可信的源码快照查阅[引导文件摘要](../../toolchain/bootstrap.sha256)，按 Git 中的 LF 换行核对下载内容。
