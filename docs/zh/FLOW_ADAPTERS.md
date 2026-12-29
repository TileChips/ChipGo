# 数字后端流程适配

流程配置把工艺、工具及独立验收绑定为一个可选 ID。可在「规格」选择内置工艺，或在项目的 `chipgo-flow.json` 中设置 `flowProfile`。请求中的显式流程 ID 优先。任务确认时冻结流程，切换工艺后从综合开始。

| 流程 | PDK | 标准单元库 | 默认时序角 |
| --- | --- | --- | --- |
| `orfs` | [`nangate45`](../../engine/chipgo_engine/platforms/nangate45/README.md) | `NangateOpenCellLibrary` | 典型角 |
| `orfs-sky130hd` | [`sky130hd`](../../engine/chipgo_engine/platforms/sky130hd/README.md) | `sky130_fd_sc_hd` | TT, 1.80 V, 25 °C |
| `orfs-gf180` | [`gf180`](../../engine/chipgo_engine/platforms/gf180/README.md) | `gf180mcu_fd_sc_mcu9t5v0` | TC / TT, 5.0 V, 25 °C |

内置流程在所选工艺角要求 setup、hold 裕量为有限非负值，布线 DRC、KLayout DRC、天线和电气检查均须通过。通过 `eda_flow_profiles` 可查看 `capabilities.nativeLvs` 和 `capabilities.antennaRepairMode`。GF180 使用 GF180MCU-C / 5LM / 9K。整芯片密度有单独规则。[GF180 规则来源](../../engine/chipgo_engine/platforms/gf180/README.md)

## 注册和执行示例

在源码 Host 启动前，把 `CHIPGO_FLOW_REGISTRY` 指向管理员维护的绝对路径。从 `desktop/` 启动本仓库示例。

```powershell
$env:CHIPGO_FLOW_REGISTRY = (Resolve-Path examples/flow/registry.json).Path
npm start
```

```bash
CHIPGO_FLOW_REGISTRY="$(pwd)/examples/flow/registry.json" npm start
```

用 `eda_flow_profiles({})` 查看可选流程。向 `task_propose.definition` 传入 `flowProfile:"script-demo"`、周期和 `acceptance:"physical-signoff"`。确认后调用 `eda_begin`，以 `attempt-01/input-lock.json` 作为首份评审证据。用 `eda_review`、`eda_advance` 和 `eda_evidence` 逐步检查各阶段，最后调用 `eda_verify` 或推进到 verify，并读取 `verdict.json`。用 `npm run test:flow-profiles` 验证示例 API 路径。[注册表示例](../../desktop/examples/flow/registry.json) · [适配器示例](../../desktop/examples/flow/adapter.py) · [本地 API](AGENT_API.md) 示例返回 `TEST_ONLY`，仅用于验证接口。

| 阶段 ID | 工程职责 |
| --- | --- |
| `synthesis` | 综合与约束交接 |
| `floorplan` | 布局规划与供电 |
| `placement` | 布局与合法化 |
| `cts` | 时钟树综合 |
| `route` | 全局与详细布线 |
| `extracted_sta` | 提取寄生参数并进行 STA |
| `signoff` | 签核检查和交付归集，随后进入独立验收 |

## 工具注册与执行位置

| 配置 | 要点 |
| --- | --- |
| `technologies` | 声明 PDK、标准单元库、时序角、用途及执行机绝对文件路径。生产配置填写实际文件的 SHA-256。 |
| `adapters` | 声明 `version`、`inputs`、`outputs`、`preflight` 和 `command`。命令用 argv 数组，预检检查真实工具版本和许可证。可用 `cores` 指定核时核算的并行度，默认 1。 |
| `script` | 路径相对注册表解析。Host 保存脚本快照并纳入合同摘要，独立 argv 参数 `{script}` 与 `{python}` 分别指向冻结脚本和工作进程的 Python。 |
| `profiles` | 绑定工艺、有序阶段适配器列表、独立 `verifier` 与执行位置。所有阶段使用同一目标。 |

三个桌面平台使用相同注册格式。本机内置流程共用同一 Linux 镜像。自定义 `native` 适配器直接在 Host 上运行，需要该系统上的 Python 和工具。使用 `ssh` 与 `sshTarget` 可选择已注册的远端环境。[环境准备](EDA_ENVIRONMENT.md) · [SSH 后端](SSH_BACKEND.md)

`script-alternate` 展示单阶段替换，`extracted_sta:["extract","sta"]` 展示 SPEF 提取和 STA 串联。为不兼容的产物格式注册显式转换步骤，私有数据库的格式 ID 应标明厂商与兼容版本。

### 适配器边界与约束

注册流程按冻结配置执行预检、阶段命令和检查点恢复。桌面 Host 和主控制器按流程加载工具。注册流程的执行快照、空闲恢复和 SSH 工作进程无需 ORFS 镜像锁、工艺目录或内置 Tcl。`eda_environment` 运行所选适配器的预检。`eda_config_check` 的 `input-admission` 只检查工程输入，`memory.status: unverified` 表示尚未验证存储器映射。

生成 SDC 时，注册流程只使用本工艺声明的 `defaultDriver`，例如 `["DRV_X2", "Q"]`。未声明时，模板对数据输入假设 0.15 ns 的转换时间，使用 `set_input_transition`。如需指定真实驱动或其他转换时间，请提供工程 SDC。即使 PDK 同名，也不会借用内置工艺的驱动单元。

历史记录与优化页读取阶段收据中的指标和报告。独立验收要求覆盖全部冻结时序角，`TEST_ONLY` 不能视为通过。内置 ORFS 仍负责自身的 Tcl、检查点名称、ODB 导出和 KLayout 验收。其他工具应显式注册对应能力。

### 指标审查与修复边界

`engine/chipgo_engine/flow-providers.json` 声明内置流程的保留标识和注册流程快照所需的文件。新增引擎依赖时，同步更新 `engine/runner/engine-inventory.json`。内置流程会验证所选镜像、工艺和脚本。注册流程不能覆盖内置标识。

- 注册流程从已完成的阶段收据提取指标。审查时核对输入、工具身份、检查点、收据及报告哈希。建立和保持时间取自同一阶段，缺失的值保持未知。功耗来自适配器实测，不触发内置功耗命令。
- `eda_repair_candidates` 按阶段和时序角比较可追溯的修复记录。`eda_repair_policy` 只列出适配器声明的参数和可用的 ECO。修改参数后，最多复用其首次生效阶段之前的检查点。修复仍遵守证据审查、执行授权、参数锁、预算及独立复验。
- 内置流程的指标解析、拥塞探测和修复规则由 `orfs_review.py` 和 `orfs_control.py` 处理。注册流程通过 `adapter_review.py` 和 `registered_control.py` 处理对应操作。

### 为 Agent Core 和优化页面声明参数

在生产适配器的注册项中声明允许变更的数值参数。参数名在流程内唯一，类型为 `integer` 或 `number`。例如，布线适配器可以声明以下字段。

```json
{"repairParameters":{"EFFORT":{"type":"integer","min":1,"max":3}}}
```

脚本须读取请求的 `parameters.EFFORT` 并将它传给工具。确认任务时冻结参数范围和所属阶段。修改布线参数时，默认复用通过校验的 CTS 或更早的检查点。修改综合参数时从头执行。明确指定的检查点失效时会拒绝请求。未声明参数的流程和 `testOnly` 流程不开放自主优化。通过验收后继续自主实验需要已确认的优化目标和剩余预算，每个分支仍须逐阶段审查并独立验收。

独立验收回执可提供 `areaUm2`、`wirelengthUm` 和 `power`。功耗使用 `power-estimate.json` 的完整记录格式，单位为 W，覆盖全部冻结工艺角，取各角总功耗的最大值。每个角的 `path` 相对于验收回执目录，`sha256` 必须匹配报告。功耗比较要求时钟周期、测量方法、活动假设和覆盖范围一致，门级 VCD 还要匹配负载摘要和采样窗口。缺少目标所需的独立证据时，阶段估算不能作为提升基线的依据。

## 脚本协议与独立验收

运行合同使用阶段 schema 2，注册表使用 schema 1。默认的 `request` 驱动在独立步骤目录中执行工具，将 JSON 请求的绝对路径追加为最后一个参数。请求包含阶段和适配器身份、工艺、冻结输入清单、输入文件身份、输出契约及输出目录。将非空产物写在输出目录内，在 `result.json` 中记录相对路径和实测指标。时序值应注明角和覆盖范围。

`inputs` 按用途提供 `absolutePath`、`format`、`stage` 和 `sha256`。执行器在下游读入时校验格式、哈希和冻结输入清单。包装脚本应等待实际 EDA 进程退出，以便执行器跟踪退出码、超时和取消。

```json
{"artifacts":{"parasitics":"design.spef"},"metrics":[{"key":"setup_ns","value":0.23,"unit":"ns","corner":"typical","coverage":"post-route","report":"timing.rpt"}]}
```

验收适配器独立检查最终产物，并将结果绑定到 `artifactHashes` 与 `inputManifestSha256`。已冻结的面积或边界要求对应 `areaUm2` 或 `dieAreaUm`。接口示例标记为 `testOnly`，返回 `TEST_ONLY`。工程交付使用生产分析工具。

在 `verifiedDesign` 中用 `top`、`clock`、`periodNs`、`sdc` 和按要求提供的 `ports` 标明实际验证对象。`sdc` 将 `PNR_SDC_FILE` 和 `SIGNOFF_SDC_FILE` 映射到 SHA-256，`ports` 将端口名映射到 `[direction,width]`。`checks` 要求每个冻结角报告 setup 和 hold 的 `slackNs`，为电气、天线、DRC 和 LVS 报告整数 `violations`。每项同时给出 `passed`、相对路径 `report` 与 `sha256`。通过要求时序裕量非负、违例数为零。

同一冻结流程下可用 `eda_recover` 恢复。切换工具组合须重新确认流程，可用 `eda_begin.reuse_from` 引用同一会话的已停止运行。执行器根据输入身份、工艺、上游适配器与检查点收据确定可复用边界。下游阶段和独立验收重新执行。

## 接入工具的 Tcl、报告和版图

管理员可以在单个适配器上配置 `binding`，各项可独立选用。未配置时沿用原脚本协议。内置 ORFS 流程无需修改。下面是注册表中 `adapters.synthesis` 的示例。请替换工具名、启动参数、版本和工艺角，在注册表旁提供实际的 `synth.tcl`。

```json
{
  "version": "vendor-1.0",
  "script": "synth.tcl",
  "preflight": ["vendor-shell", "-version"],
  "command": ["vendor-shell", "-file", "{script}"],
  "inputs": {},
  "outputs": {"netlist": "verilog", "constraints": "sdc"},
  "binding": {
    "driver": "tcl",
    "artifacts": {"netlist": "mapped.v", "constraints": "mapped.sdc"},
    "reports": [
      {"file": "timing.rpt", "format": "text", "metrics": [
        {"field": "WNS (ps)", "key": "setup_ns", "corner": "typical", "unit": "ns", "scale": 0.001}
      ]},
      {"file": "qor.json", "format": "json", "metrics": [
        {"field": ["summary", "power_mW"], "key": "power_w", "unit": "W", "scale": 0.001}
      ]}
    ]
  }
}
```

```tcl
set r $::chipgo::request
set inputDir [dict get $r inputDir]
set tech [dict get $r technology]
set params [dict get $r parameters]
set netlist [dict get $r outputFiles netlist]
set sdc [dict get $r outputFiles constraints]
lassign [dict get $r reportFiles] timingReport powerReport
```

- `tcl` 驱动只替换命令中独立的 `{script}`，不追加请求参数。工具须支持 Tcl 8.5 的字典和 UTF-8 脚本。`::chipgo::requestFile` 是请求文件的绝对路径。Tcl 脚本用厂商命令读取输入、执行阶段并写出上面指定的文件。下游脚本可用 `dict get $r inputs design absolutePath` 读取已声明的 `design` 输入。参数作为数据传入，避免用 `eval` 拼接命令。版本检查、许可证检查和路由探测沿用原协议。
- `artifacts` 必须覆盖全部输出角色。路径相对于步骤目录，由脚本建立所需子目录。声明后执行器可生成 `result.json`，省略时仍由脚本或转换器提供。不要占用 `request.json`、`result.json`、`execution.json` 等保留文件。请求中的 `outputFiles`、按声明顺序排列的 `reportFiles`、`layoutFile` 仅在对应配置存在时提供。
- `text` 精确匹配唯一的字段名和数字，例如 `WNS (ps) : -120` 或 `WNS (ps) = -120`。`json` 按键逐层读取数值，文件上限 32 MiB。原值乘 `scale` 后按 `unit` 记录，默认倍率为 1。字段缺失、文本字段重复或数值无效都会使阶段失败。时序使用 `setup_ns`、`hold_ns`、`setup_tns_ns`、`hold_tns_ns` 和已注册角，违例端点数使用 `setup_endpoints`、`hold_endpoints`（`count`），面积使用 `area_um2`（`um2`），功耗使用 `power_w`（`W`）。
- 对于复杂表格或私有数据库，可在 `binding` 增加 `"postprocess":{"script":"convert.py","command":["{python}","{script}"]}`。工具成功后，执行机在剩余时限内运行转换器，末尾追加请求路径，转换失败会使阶段失败。转换器和主脚本都纳入流程摘要，修改后重新确认流程并检查可复用边界。
- 在 `reports` 中增加 `{"file":"paths.json","format":"timing-paths-v1"}` 或 `{"file":"markers.json","format":"markers-v1"}`。每份文件是最多 1 MiB 的 JSON 数组，元素分别形如 `{"startpoint":"A","endpoint":"B","slackNs":-0.12,"nets":["n"],"instances":["u"]}` 或 `{"rule":"spacing","xUm":1.2,"yUm":3.4,"layer":"M1"}`。空数组可清除上阶段同类记录。坐标单位为微米。
- 在物理阶段的 `binding` 中增加 `"layout":{"format":"chipgo-v1","file":"view.json"}`。工具或转换器写出最多 32 MiB 的 JSON，例如下方数据。`units` 为每微米数据库单位数，几何坐标使用数据库单位。`core` 默认等于 `die`。实例使用名称和矩形，网络按从 0 开始的图层索引分组，每四个数表示一个矩形。至少导出实例或网络之一。抽样时设置 `placementTruncated:true`。SSH 可只回传派生视图，无需把私有数据库注册为交付文件。视图缺失或无效会记录警告，不能据此判定验收通过。独立验收仍必须提供完整证据。

```json
{"version":1,"units":1000,"die":[0,0,10000,8000],"layers":["M1"],"instances":[["u",100,200,300,400]],"nets":[["n",[[0,[100,200,500,220]]]]]}
```

## 宏视图

在工程配置中用 `ADDITIONAL_LEFS`、`ADDITIONAL_LIBS`、`ADDITIONAL_GDS` 和 `ADDITIONAL_CDL` 传入相对路径数组。显式提供 GDS 时，为设计使用的每个 LEF 单元提供对应 GDS。LVS 参考库的子电路名应唯一。宏视图随输入冻结，更换后重新准入。

使用原生 `orfs.json` 做物理验收时，可以直接提交 `design.config`。有功耗测试台或已冻结的负载时，重试必须保留该负载。要求门级活动功耗时，在 `project_prepare` 提供 `preflight.workload`，并在 `task_propose` 设置 `definition.execution.require_power_workload=true`。无向量估算不能用于证明负载功耗改善。

### 物理实现调优

默认配置用于首轮实现。失败后，用 `eda_repair_policy` 核对证据、剩余预算、明确锁定的参数和可复用检查点。连续两次出现同类失败时，`strategy_change` 会列出两次尝试并建议切换修复方法。调优时须保留 RTL、时序约束、固定的芯片与核心边界、宏视图和 I/O 窗口。

* 电源网格生成后若出现 `PSM-0043` 或 `PSM-0069`，先查供电网络、宏朝向和电源轨可达性。Nangate45 依据宏引脚几何选择是否将 metal4 电源轨直连 metal7。项目指定的 `PDN_TCL` 优先。重复短路时先检查宏布局。
* 自动宏布局的 `RTLMP_MIN_CHANNEL_SIZE` 接受一个宽度或一对 X、Y 宽度，单位为微米。`MACRO_ROWS_HALO_X` 和 `MACRO_ROWS_HALO_Y` 控制布局行在宏周围的留白。`ABC_AREA` 用于面积优先映射，`GPL_PLACE_IOS` 启用并行 I/O 布局，`MAX_ROUTING_LAYER` 指定该平台的最高布线层。
* 源端隔离在时钟树综合后执行，保留原网全部负载。`CAP_MARGIN` 和 `SLEW_MARGIN` 可设置 0 至 60% 的修复裕量，验收限制不变。`ELECTRICAL_UPSIZE` 应用于测量对应的时钟树检查点。重建网表或时钟树后应重新测量。
* 准入会拦截不支持的字面 Tcl 命令和互斥的 PDN 选项。动态 Tcl 仍需在执行时验证。

### 原生 LVS 和天线修复

| 平台 | 独立验收的 LVS 范围 | 天线修复 |
| --- | --- | --- |
| Nangate45 | 无原生规则，记录 `lvs_mode=skipped_non_native`、`lvs_pass=null`。所有必要检查通过后才记为 `PASS`。 | `buffer_isolation` 缓冲隔离 |
| SKY130HD、GF180 | 必须匹配。KLayout DRC 发现违例时本轮失败，记录 `lvs_mode=skipped_drc_failed`。修复后复验仍须通过 LVS。 | `diode` 二极管 |

验收范围由平台决定，`orfs.json` 的 `LVS_MODE` 无法覆盖。已有的 `auto`、`full` 和 `macro_blackbox` 配置继续校验输入。历史宏黑盒回执仅覆盖宏边界连线，未比对内部晶体管。源码中的 FreePDK45 比对规则可用于独立研究。

在 Nangate45 上，查看 `verdict.json` 中的 `antenna_sources` 和 `measured_repairs`。顶层输入 `ports` 对应 `ANTENNA_BUFFER_PORTS`，宏输出 `macro_outputs` 对应 `ANTENNA_BUFFER_MACRO_OUTPUTS`，常量驱动的宏输入 `macro_tie_inputs` 对应 `ANTENNA_BUFFER_MACRO_TIES`。最后一类要求单个常量单元仅驱动已核实的宏输入。首次重试时对每个受影响类别优先用 `["*"]`。需要缩小范围时，列出端口名或 `实例/路径/引脚` 形式的宏引脚名。修复后复查布局、时序、电气限制和 KLayout DRC。

在源码环境中，可用以下命令核对单个 SRAM 宏的展平版图与参考网表，查看 `lvs.json`。已有展平输入时可省略 `--normalize`。工程仍需完成全流程验收。

将 `MACRO`、`GDS`、`CDL` 和 `OUTPUT_DIR` 分别设为宏名、版图路径、参考网表路径和新的输出目录。在仓库根目录运行。

```bash
python3 engine/chipgo_engine/lvs/qualify_sram.py "$MACRO" "$GDS" "$CDL" "$OUTPUT_DIR" --normalize
```

<a id="diagnostics"></a>

## 脚本后端准入、诊断和恢复

源码 Host 在创建脚本流程运行前执行准入检查。在同一执行账号下，相同冻结配置的并发检查共用一次探测。成功结果可复用 120 秒，失败结果退避 30 秒。失败回执中的 `retryAfterEpoch` 采用 Unix 秒。变动工艺文件或已登记的远端脚本会使缓存失效。可用 `CHIPGO_PROBE_CACHE` 在执行机上指定该账号的缓存目录。

### 站点适配器

使用 `preflight` 和 `command` 参数数组注册工具。`preflight` 校验实际安装并输出预期版本。依赖站点授权的工具可以通过 `licenseProbe` 在阶段启动时检查服务可用性。以下是布线适配器可额外声明的字段。

```json
{
  "licenseProbe": ["{python}", "{script}", "--check-access"],
  "licenseTimeoutSeconds": 120,
  "minimumSeconds": 60,
  "diagnosticLogs": ["route.log", "connectivity.rpt"],
  "diagnosticParsers": {"route.log": "vendor", "connectivity.rpt": "report"},
  "repairParameters": {"REMOVE_FILLERS": {"type": "integer", "min": 0, "max": 1}},
  "probeCommand": ["{python}", "{script}", "--route-probe"]
}
```

`minimumSeconds` 是启动前必须可用的最小时间。API 返回的 `executionSummary.budget` 包含阶段上限、项目截止时间、剩余墙钟、核时和限制来源。项目未设置的预算维度显示为空。远端实际作业的 `steps[].budget` 记录登记时的额度。一次运行的多个适配器共享该阶段截止时间。

站点包装脚本在请求的 `parameters` 对象中接收经验证的参数，并负责将其落实到工具脚本。示例参数用于在 post-route hold ECO 之前移除填充单元，并在输出前重新添加填充单元、连接电源、检查连通性和重新签核。参数归属的阶段及其下游需要重新执行。调用方通过 `eda_repair_policy` 读取当前注册参数，审阅失败证据后通过 `eda_restart` 开始新尝试。可选的布线探针读取同一尝试的已封存 CTS 交接物，在独立目录执行，并通过 result.json 返回指标及其原始报告。相同检查点和参数复用已发布的探针回执。

对导入的含 ROM 网表，可在综合和签核适配器声明 `memoryImages`，例如 `{"hex/weight_l1.hex":"compiled_weight_l1"}`。右侧是工艺文件清单中已固定哈希的**生成该网表时实际使用的存储器文件**。运行时会比较冻结输入与该来源并记录 memory-inputs.json。此项验证映像来源一致。逻辑等价和版图一致性分别按合同验证。LVS 站点脚本可在生成 reference.sp 后、启动检查器前调用 `spice_inputs.validate_reference(reference, libraries)`，在输入中存在未定义子电路时返回文件行号。

### 读取证据

`eda_evidence` 的阶段回执包含首条已登记的工具错误、报告行号、源位置和哈希。通过 `eda_read(evidence_id, offset, limit)` 分段读取同一份日志。包装器和实际工具的退出码分别记录。检查同一候选布线时结合 DEF 几何、详细布线日志和连通性报告。`checkCoverage` 记录由验收证据确认的天线计数覆盖范围。零字节、缺失或不匹配的签核报告无法形成通过结论。
