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

准备新版本时，`desktop/package.json` 记录候选版本，`desktop/src/runtime/release-series.json` 的 `publishedVersion` 记录已发布的安装包版本。发布成功并验证下载后，同步更新 `publishedVersion`、两份 README 的发布公告和手动下载链接。镜像和工具链清单独立编号。

## 组件组合的发布资格

对已审阅的提交手动运行 `Desktop component qualification`，输入所选提交的完整 SHA。工作流需要已配置的 `component-candidates` 受保护环境和带 `component-qualification`、目标平台标签的临时原生交互式运行器。目标包括 `darwin-arm64`、`darwin-x64`、`linux-x64` 和 `win32-x64`。运行器要有空实例目录、Bash、图形会话及平台构建依赖。验证作业只读仓库，不接触签名密钥。平台进入矩阵不代表该平台已获发行支持。

在 macOS 上使用两个已审查且完成本地签名校验的测试构建执行单组件切换。先分别用各自源码的 `verify-package.mjs` 核验目录制品。使用同一目标、通道、工具链和协议，候选序号必须更高。参数可选 `client`、`host`、`runtime`、`core` 或 `engine`。

```sh
cd desktop
npm run test:component-upgrade -- /tmp/baseline/ChipGO.app /tmp/candidate/ChipGO.app client
```

仅传入基线时验证同版本重启。脚本会在临时目录缓存经清单验签和摘要核对的手册，使用隔离配置与本机 Docker。每次启动都检查组合 ID、Host 连接和同一个测试会话，最后用基线显式回退。成功后清理测试目录，失败时保留诊断。输出包含各组件摘要和启动用时。该检查覆盖会话列表恢复，旧任务续写和发行签名仍需单独验证。

自动检查从拒绝混装开始，随后执行源码、旧接口、集成、UI 和 API 测试，验证打包目录，在临时副本中分别修改工作台、DSH 回执、Agent 入口、Core 和引擎文件并复算全部摘要。仅对应组件的摘要应变化，原组合必须拒绝加载，恢复原文件后组合 ID 应一致。报告的 `trials` 还记录每种改动在空目录中的两种状态恢复演练。一次模拟试启写入中断，检查历史还原和拒绝重试。另一次提交试启，再显式回退。演练仅处理临时收据和模拟会话，不执行修改后的程序。CI 还会启动实际制品两次，检查隔离会话能否恢复。内部归档包括重启记录和 `candidate-only` 报告，后者包含组合、构建来源和仍需实测的项目。失败和跳过原因记录在对应步骤日志中。

发布人员还需在各平台用空测试配置安装和验证最终制品。以下操作在 `desktop/` 下执行。先用已有的安装包验签流程核对安装包，再从这份安装包取得应用目录。为每个目标保留独立的批准记录。

```sh
node scripts/verify-package.mjs "$app"
node scripts/qualify-components.mjs "$app" "$report" "$installer" "$review"
```

`review` 是经人工核对的内部 JSON，必须包含 `source`、`target`、`id`、`artifactSha256`、`reviewer`、`checks` 和 `recovery`。使用干净检出，报告保存在源码目录外。每个 `checks` 键取自 [requiredChecks](../../desktop/scripts/qualify-components.mjs)，值为 `passed` 或 `skipped: 具体原因`。核对旧会话续写、窗口重启、取消、团队授权、外部工程编译与波形、物理运行和独立验收。分别实测仅换工作台、仅换 DSH 及必要适配、仅换 Host（含 Agent）、仅换 Core、仅换 Engine。记录每次其余组件摘要、旧任务恢复结果和回退耗时。禁止使用正式版用户数据。

`recovery` 记录 `milliseconds`、原会话数 `sessions`、恢复数 `recovered`、重复执行数 `duplicates` 和任务丢失数 `lost`。会话数必须一致且大于零，重复与丢失必须为零。任何缺项、跳过、失败或制品不一致都会阻止晋级。脚本只核对证据一致性，批准人的身份及实际安装来源由发布人员在受保护流程中复核。

仅将同一份验签通过的制品按预览、小范围、稳定的顺序放量。重新构建、重签或更换通道导致制品变化时，重新验证。出现异常即停止推送，保留证据并按[桌面试启与恢复流程](HARNESS_UPGRADE.md#桌面组件准入与试启)处理。公私仓库的发行附件都只放安装包，签名清单嵌入发行说明，资格报告留在内部。

## 准备新版本

公开源码应从已审查的完整提交导出，使用 `node desktop/scripts/export-reviewed-source.mjs <commit> <output.tar>`。仅在组织仓库创建对应版本的标签。发布前核对授权、维护者身份与镜像归属。macOS 应用采用临时签名，未经 Apple 公证。Windows 与 Ubuntu 安装包通过发行说明中的签名清单验证。

一行命令从 `main` 分支获取安装脚本。脚本从指定提交下载辅助程序并校验其 SHA-256，再由辅助程序查询最新稳定版。需要时，脚本会下载并校验临时 Node.js 运行环境。若 GitHub API 返回 403 或 429，脚本改从最新发行页读取签名清单，仍会校验签名、大小和 SHA-256。执行前可从可信的源码快照查阅[引导文件摘要](../../toolchain/bootstrap.sha256)，按 Git 中的 LF 换行核对下载内容。

## 维护安装包

`install.sh` 和 `install.ps1` 只安装已签名的发布包。源码初始化使用 `npm run setup`。打包时按[平台锁文件](../../desktop/src/runtime/python-lock.json)下载并校验 CPython，签名后在对应平台验证解释器和引擎。发布前完成[镜像发布和校验](../../toolchain/README.md#maintain-the-release)，并检查 Ubuntu 引导层可匿名访问。

本地发布工具通过 `CHIPGO_PRIVATE_REPOSITORY` 读取审核仓库的 `组织/仓库` 路径。从公开仓库构建协作者安装包时，设置同名 Actions 变量。工作流仅在构建副本中注入协作者的更新源。公开发布包只引用公开仓库。
