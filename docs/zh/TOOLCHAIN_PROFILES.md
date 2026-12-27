# 按项目选择 ORFS 工具链

未指定工具链时使用随应用发布的 `bundled`。同一台执行机可以保留多组镜像。项目只选择名称，镜像、容器路径和版本要求由操作员在项目外管理。自定义流程适配器沿用自己的注册表。

执行机需要 Python 3.11 或更高版本。启动前确认 Host 的 PATH 指向该版本。镜像内的 Python 由 ORFS 管理。

## 配置与验证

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

## 可选字段

| 字段 | 约定 |
| --- | --- |
| `root`、`tools` | `root` 必填，指向容器内 ORFS 根目录。可用 `tools.environment`、`openroad`、`yosys`、`klayout` 指定容器内绝对路径。环境脚本需设置 `FLOW_HOME`。 |
| `requires` | 可指定 `openroad`、`yosys`、`klayout`、`verilator`、`iverilog`、`vvp` 的版本标记，例如 `{"iverilog":"11.0","vvp":"11.0"}`。仿真器还要通过实际编译和运行。 |
| `targets`、`scripts` | 阶段名映射到 Make 目标，例如 `{"placement":"place"}`。脚本用相对 `flow/` 的原文件名映射到新文件名，供归档和综合入口使用。镜像自己的 Makefile 仍须正确调用上游脚本。 |
| `reports`、`metricKeys` | `route` 和 `finish` 可指定原生 JSON 文件名。用完整标准指标名映射到新字段，如 `{"finish__timing__setup__ws":"setup_slack"}`，数值含义和单位须一致。 |
| `checkpoints` | 将 `engine/chipgo_engine/implementation-parameters.json` 中的检查点文件名映射为同扩展名的原生文件名，保持一一对应。 |
| `platformHashes` | 以工艺 ID 为键，给出对应 `engine/chipgo_engine/platforms/<id>/lock.json` 中 `assetHashes` 的完整文件集合和审核过的 SHA-256。 |

自检覆盖镜像身份、工艺文件、Make 目标、Tcl、OpenDB Python 和仿真器。更换版本后还应在实际工程上回归。流程拓扑、Tcl 接口、数据库格式、报告结构或单位变化时，需要更新对应适配器并复验。

## 更新随应用发布的默认版本

在 [orfs-lock.json](../../engine/chipgo_engine/orfs-lock.json) 中更新镜像摘要，`build` 指定 ORFS 基础镜像、仿真器版本和源码校验值。在 `desktop/` 运行 `npm run toolchain:sync` 和 `npm run toolchain:sync -- --check`，并按[工具链说明](../../toolchain/README.md)更新镜像身份、离线手册和发布资源。
