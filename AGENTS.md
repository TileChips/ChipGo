# ChipGO 项目约定

## 本机双版本与源码启动

- macOS 自动化界面测试使用独立的 `EDA_STUDIO_TEST_DATA` 目录，并为测试进程设置 `CHIPGO_TEST_DISPLAY=secondary`。主窗口和版图窗口只在副屏后台展示，不抢占焦点。没有副屏时保持隐藏，不在主屏弹窗。不要全局设置测试变量。
- 源码测试版从当前仓库的 `desktop/` 执行 `npm start`，使用 Node.js 24.24.0（24.x 最低 24.22.3）。启动脚本先构建客户端，再读取本机的 `desktop/.env.source`。正式版通过安装包安装，从应用程序目录打开。不要用源码构建覆盖已安装的正式版。
- 本机可在 `desktop/` 执行 `export PATH="$PWD/.runtime/source-node/bin:$PATH"` 使用源码版独立的 Node 和 npm，仅对当前 Shell 生效。如果本机 Shell 找不到 npm，且依赖已经安装，可在 `desktop/` 将 `.runtime/host-runtime` 加入当前进程的 PATH，再执行 `node scripts/build-eda-client.mjs && node --env-file=.env.source ../node_modules/electron/cli.js .`。启动前确认 Node 版本和环境文件均有效。
- 在本机的 `.env.source` 中将 `EDA_WORKSPACE` 设为当前仓库的绝对根目录，目录中必须有 `desktop/eda/engine.py`。使用本机 Docker 的 Linux 容器。启动时会自动检查 Docker 并准备固定摘要的镜像，不需要单独设置虚拟机。检查父进程中同名变量是否覆盖本地配置。不要全局导出这些变量或提交本机配置、密钥与令牌。
- macOS 下源码测试版和正式版的数据目录分别是 `~/Library/Application Support/ChipGO-Source` 和 `~/Library/Application Support/ChipGO`。分别维护工作区、会话、`dsh-home`、登录凭据、API 连接文件和运行记录。不得通过复制、软链接、数据迁移或配置覆盖让两个版本共用工作区或会话。既有正式版历史留在原处。
- 从源码启动后，确认窗口标题带有“源码测试版”，核对引擎路径和本地 API，再实际运行环境自检。macOS 正常结果应为 `ready`，无失败或警告。双版本同时运行时，应核对两个 Host 的 PID、工作区路径和会话 ID 均互相独立。
- 从 `desktop/` 调用本地 API 时显式指定目标版本的连接文件。以下命令用于本机源码版。正式版使用自己的连接文件。

```sh
connection="$HOME/Library/Application Support/ChipGO-Source/dsh-home/eda-agent-api/connection.json"
node scripts/agent-api.mjs --connection "$connection" --path /v1/health
node scripts/agent-api.mjs --connection "$connection" --operator --method POST --path /v1/ui/environment-check
```

## 发布附件

公私仓库的应用 Release 只上传各平台安装包，不上传 JSON 清单、SHA 校验文件或其他辅助附件。签名和完整性校验仍需执行，签名清单内嵌在发行说明中。

## 实验设计来源

- 所有设计实验和基准评测只使用 Chip-Agent-Bench 默认分支最新版本中仍存在的工程。按该版本的 README 和 `configs/g1_families.yaml` 从 `benchmark/designs/` 选取工程，使用配套的 RTL、ORFS 配置、约束、宏库配置和验证负载。
- 禁止从 Git 历史、旧分支、归档或缓存中恢复或复用已删除的设计。原工程已删除时，改选当前版本中的工程，重新跑基线和对照测试。
- 每轮对比记录 Chip-Agent-Bench 的提交号、工程和配置，优化前后使用同一份输入。
- 不向 ChipGO 源码添加或复制具体设计。唯一允许随源码保留的设计示例是 `desktop/examples/projects/PicoRV32/`。
- 需要新增实验设计时，在 Chip-Agent-Bench 中维护。实验工作副本和结果放在源码目录之外。

## DeepSeek Harness 升级

- 先保留源码测试版回退点，在隔离的源码副本和空测试配置中升级。禁止用正式版验证升级、迁移或回滚。
- 在 desktop/ 运行 `npm run harness:check` 核对依赖和客户端清单。升级步骤、适配位置与回归要求见 [Harness 升级说明](docs/zh/HARNESS_UPGRADE.md)。
