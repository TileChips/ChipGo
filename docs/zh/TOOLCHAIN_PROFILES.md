# 按项目选择 ORFS 工具链

未指定工具链时使用随应用发布的 `bundled`。同一台执行机可以保留多组镜像。项目只选择名称，镜像、容器路径和版本要求由操作员在项目外管理。自定义流程适配器沿用自己的注册表。

使用宿主机原生脚本适配器时，请在启动前将可用的 Python 放在 Host 的 PATH 前面。七阶段 Host API 回归已用 Python 3.12 验证。macOS 自带的 Python 3.9 无法加载适配器类型注解。此设置与 ORFS 镜像里的 Python 相互独立。

## 配置与验证

在 `desktop/` 中运行下列命令，以当前默认配置创建一个新文件。将示例路径换成你自己的绝对路径。已有文件请直接在 `profiles` 下增加条目。

```sh
export CHIPGO_TOOLCHAIN_REGISTRY="$HOME/chipgo-toolchains.json"
node - <<'JS'
const fs = require('node:fs');
const lab = require('./eda/orfs-lock.json');
delete lab.distribution;
fs.writeFileSync(process.env.CHIPGO_TOOLCHAIN_REGISTRY,
  JSON.stringify({schema: 1, profiles: {lab}}, null, 2), {flag: 'wx', mode: 0o600});
JS
npm run toolchain:check -- --registry "$CHIPGO_TOOLCHAIN_REGISTRY" --profile lab --flow orfs
```

桌面端从启动进程继承该变量，未设置时读取应用数据目录下的 `eda-environment/toolchains.json`。macOS 源码版的数据目录为 `~/Library/Application Support/ChipGO-Source`。也可只在源码版的 `desktop/.env.source` 指定注册表路径。保留名称 `bundled` 由应用管理。

1. 提前在执行机的 Docker 中安装候选镜像。使用同一 Docker 引擎运行 `docker image inspect REF --format '{{.Id}} {{.Os}}/{{.Architecture}} {{json .RepoDigests}}'` 读取标识。将 `image` 写为仓库名加 `@sha256:…`，`simulation_image` 写为带标签的名称。分别填入 `image_id`、`simulation_image_id` 的完整本地 ID 以及共同的 `architecture`。仓库摘要与镜像 ID 可能不同。运行按 ID 选镜像，禁止自动拉取。
2. 调整下表中有变化的字段，重新执行自检。另两个内置流程名为 `orfs-sky130hd` 和 `orfs-gf180`。远端检查追加 `--host SSH别名 --root /绝对路径`，工具链必须在远端可用。
3. 在设计工程根目录的 `chipgo-flow.json` 中写入 `{"flowProfile":"orfs","toolchain":"lab"}`，新建并确认任务。确认前会探测所选环境。新任务记录配置快照和摘要，修改注册表不会改变已确认任务。保留旧镜像、PDK 和 LVS 运行库供历史任务使用。切换版本时开启新任务并重新验证，避免跨版本复用 ODB。

## 可选字段

| 字段 | 约定 |
| --- | --- |
| `root`、`tools` | `root` 必填，指向容器内 ORFS 根目录。可用 `tools.environment`、`openroad`、`yosys`、`klayout` 指定容器内绝对路径。环境脚本需设置 `FLOW_HOME`。 |
| `requires` | 可指定 `openroad`、`yosys`、`klayout`、`verilator`、`iverilog`、`vvp` 的版本标记，例如 `{"iverilog":"11.0","vvp":"11.0"}`。仿真器还要通过实际编译和运行。 |
| `targets`、`scripts` | 阶段名映射到 Make 目标，例如 `{"placement":"place"}`。脚本用相对 `flow/` 的原文件名映射到新文件名，供归档和综合入口使用。镜像自己的 Makefile 仍须正确调用上游脚本。 |
| `reports`、`metricKeys` | `route` 和 `finish` 可指定原生 JSON 文件名。用完整标准指标名映射到新字段，如 `{"finish__timing__setup__ws":"setup_slack"}`，数值含义和单位须一致。 |
| `checkpoints` | 将 `engine/chipgo_engine/implementation-parameters.json` 中的检查点文件名映射为同扩展名的原生文件名，保持一一对应。 |
| `platformHashes` | 以工艺 ID 为键，给出对应 `engine/chipgo_engine/platforms/<id>/lock.json` 中 `assetHashes` 的完整文件集合和审核过的 SHA-256。 |
| `lvsBundleSha256` | 可选宿主机 KLayout 锁文件的 SHA-256。在原 KLayout 目录旁部署 `klayout-<摘要>/klayout-lock.json` 和锁定文件。容器内 KLayout 与宿主机 LVS 运行库分别验证。 |

自检覆盖镜像身份、工艺文件、Make 目标、Tcl、OpenDB Python 和仿真器。更换版本后还应在实际工程上回归。流程拓扑、Tcl 接口、数据库格式、报告结构或单位变化时，需要更新对应适配器并复验。

## 更新随应用发布的默认版本

集中修改 [orfs-lock.json](../../engine/chipgo_engine/orfs-lock.json)。`distribution` 管理运行镜像仓库、可选的 `imageDigest` 和 `simulationDigest` 以及仿真器构建版本和源码校验值。发布版本见 [release-series.json](../../desktop/src/runtime/release-series.json)。在 `desktop/` 运行 `npm run toolchain:sync` 生成云端部署脚本、仿真 Dockerfile 的版本区段和引导校验值，再执行 `npm run toolchain:sync -- --check`。发布时仍需按[工具链说明](../../toolchain/README.md)准备和签署分发物，更新配套手册并完成各平台验收。
