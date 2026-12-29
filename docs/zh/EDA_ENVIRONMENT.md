# 本机 EDA 环境

[安装桌面应用](../../README.zh.md#安装) · [源码启动](../../README.zh.md#从源码启动桌面应用) · [SSH 执行](SSH_BACKEND.md)

桌面安装包内置 [Python 3.12](../../desktop/src/runtime/python-lock.json)。源码版使用宿主机的 Python 3.11 及以上版本。宿主机负责调度，Yosys、OpenROAD、OpenSTA、KLayout、Verilator 和 Icarus Verilog 在同一 Linux 镜像启动的隔离容器中运行。容器不挂载 Docker 套接字。

## 平台要求

| 平台 | 运行条件 |
| --- | --- |
| macOS Apple Silicon | Docker Desktop 使用 Linux 容器。完成授权，允许 Docker 访问工程和应用数据目录。默认镜像使用 amd64 仿真。 |
| Ubuntu 26.04 LTS Desktop x64 | 优先使用本机 Docker。安装版可按提示安装依赖并配置无根 Docker。 |
| Windows 11 x64 | Docker Desktop 使用 Linux 容器。完成系统权限与重启提示，工程放在 Docker 可访问的本地磁盘。 |

## 启动时开始对话

启动后即可输入。按回车将消息排入默认工作区的新对话，按 Esc 取消排队并保留草稿。消息会等到对话服务通过校验后再发送。没有输入内容时，应用按原有方式恢复会话。

首次启动、升级或检测到安装文件变化时，ChipGO 会完整校验应用。日常启动时，应用可复用由操作系统保护的校验记录，核对文件属性，并重新读取和校验关键启动文件。记录过期或系统安全存储不可用时，应用会重新执行完整校验。

Docker 在后台启动。镜像下载期间可以对话、查看历史，本地 EDA 任务会等待工具环境就绪。如果准备失败，点击「重试」或在设置中运行完整自检。

## 选择与检查镜像

1. 正常启动无需选择镜像来源。ChipGO 自动检查本地镜像，匹配平台和固定摘要后直接复用。缺少匹配镜像时按摘要从 [Docker Hub](https://hub.docker.com/r/chipgo/chipgo-toolchain) 拉取，界面显示下载进度。如需使用内置 [Dockerfile](../../toolchain/Dockerfile) 构建，可手动选择本地构建。
2. 在「通用设置 → 运行环境」查看镜像和资源。快速检查读取 Docker 容量、镜像 ID 和平台。完整自检还会运行工具。首次运行设计前，确认自检通过。
3. 结束活动任务后，可调整并行任务数和预留内存，或预约下次启动重新拉取或构建。保存并重启。也可以退出应用后以 `--choose-image` 启动。
4. 如果准备失败，检查 Docker 服务、Linux 容器模式、磁盘空间和网络，再重试或切换来源。失败的镜像不会替代已验证的记录。

## 源码版与离线环境

在仓库根目录运行 `npm run setup` 准备环境。首次配置可用 `npm run setup -- --pull-image` 或 `npm run setup -- --build-image` 指定来源。切换已有环境时使用下表中的命令，不需要重新安装项目依赖。

| 目的 | 命令 |
| --- | --- |
| 拉取固定版本 | `npm run runtime -- pull` |
| 从源码构建镜像 | `npm run runtime -- build` |
| 检查当前镜像与三个工艺 | `npm run runtime -- check` |
| 检查源码环境和客户端 | `npm run doctor` |

校验通过后，选择结果写入 `desktop/.runtime/eda-runtime.json`。如果显式指定 `CHIPGO_RUNTIME_MANIFEST`，应使用绝对路径。该清单优先于交互选择和 `CHIPGO_EDA_IMAGE_SOURCE`。导入镜像、指定镜像源与离线迁移见[镜像管理](../../toolchain/README.md)。

<a id="toolchain-profiles"></a>

## 按项目选择 ORFS 工具链

未指定工具链时使用随应用发布的 `bundled`。同一台执行机可以保留多组镜像。项目只选择名称，镜像、容器路径和版本要求由操作员在项目外管理。自定义流程适配器沿用自己的注册表。

### 配置与验证

下例假设执行机上已有锁文件指定的发布镜像。在 `desktop/` 中运行下列命令，读取该镜像的本地 ID 并创建注册表。将示例路径换成你自己的绝对路径。已有文件请直接在 `profiles` 下增加条目。

```sh
export CHIPGO_TOOLCHAIN_REGISTRY="$HOME/chipgo-toolchains.json"
node - <<'JS'
const fs = require('node:fs');
const {execFileSync} = require('node:child_process');
const {image, architecture, root} = require('../engine/chipgo_engine/orfs-lock.json');
const image_id = execFileSync('docker', ['image', 'inspect', image, '--format', '{{.Id}}'], {encoding: 'utf8'}).trim();
const lab = {image, image_id, architecture, root};
fs.writeFileSync(process.env.CHIPGO_TOOLCHAIN_REGISTRY,
  JSON.stringify({schema: 1, profiles: {lab}}, null, 2), {flag: 'wx', mode: 0o600});
JS
npm run toolchain:check -- --registry "$CHIPGO_TOOLCHAIN_REGISTRY" --profile lab --flow orfs
```

桌面端从启动进程继承该变量，未设置时读取应用数据目录下的 `eda-environment/toolchains.json`。macOS 源码版的数据目录为 `~/Library/Application Support/ChipGO-Source`。也可只在源码版的 `desktop/.env.source` 指定注册表路径。保留名称 `bundled` 由应用管理。

1. 在执行机上安装一个包含 ORFS、KLayout 和仿真器的镜像。运行 `docker image inspect REF --format '{{.Id}} {{.Os}}/{{.Architecture}} {{json .RepoDigests}}'`。将仓库摘要引用填入 `image`，将完整本地 ID 填入 `image_id`，并设置 `architecture`。注册的镜像按 ID 运行。
2. 调整下表中有变化的字段，重新执行自检。另两个内置流程名为 `orfs-sky130hd` 和 `orfs-gf180`。远端检查追加 `--host SSH别名 --root /绝对路径`，工具链必须在远端可用。
3. 在设计工程根目录的 `chipgo-flow.json` 中写入 `{"flowProfile":"orfs","toolchain":"lab"}`，新建并确认任务。确认前会探测所选环境。新任务记录配置快照和摘要，修改注册表不会改变已确认任务。切换版本时开启新任务并重新验证，避免跨版本复用 ODB。

### 配置字段

| 字段 | 约定 |
| --- | --- |
| `root`、`tools` | `root` 必填，指向容器内 ORFS 根目录。可用 `tools.environment`、`openroad`、`yosys`、`klayout` 指定容器内绝对路径。环境脚本需设置 `FLOW_HOME`。 |
| `requires` | 可指定 `openroad`、`yosys`、`klayout`、`verilator`、`iverilog`、`vvp` 的版本标记，例如 `{"iverilog":"13.0","vvp":"13.0"}`。仿真器还要通过实际编译和运行。 |
| `targets`、`scripts` | 阶段名映射到 Make 目标，例如 `{"placement":"place"}`。脚本用相对 `flow/` 的原文件名映射到新文件名，供归档和综合入口使用。镜像自己的 Makefile 仍须正确调用上游脚本。 |
| `reports`、`metricKeys` | `route` 和 `finish` 可指定原生 JSON 文件名。用完整标准指标名映射到新字段，如 `{"finish__timing__setup__ws":"setup_slack"}`，数值含义和单位须一致。 |
| `checkpoints` | 将 `engine/chipgo_engine/implementation-parameters.json` 中的检查点文件名映射为同扩展名的原生文件名，保持一一对应。 |
| `platformHashes` | 以工艺 ID 为键，给出对应 `engine/chipgo_engine/platforms/<id>/lock.json` 中 `assetHashes` 的完整文件集合和审核过的 SHA-256。 |

自检覆盖镜像身份、工艺文件、Make 目标、Tcl、OpenDB Python 和仿真器。更换版本后还应在实际工程上回归。流程拓扑、Tcl 接口、数据库格式、报告结构或单位变化时，需要更新对应适配器并复验。
