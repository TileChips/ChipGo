# EDA execution and independent verification

This directory provides the Python engine invoked by the DSH EDA host plugin over a bounded JSON-line bridge. The shared ORFS image is pinned in [orfs-lock.json](orfs-lock.json). [Platform registry](platforms/index.json) supplies the built-in technologies to the same launcher, implementation stages, stage evidence, and independent verifier. It declares the Liberty corner, physical assets and digests, SDC driver, supported cell repairs, and LVS runtime for each platform. The original profile and pin receipt shapes are retained so confirmed tasks and historical attempts can still be read and verified using their frozen toolchain.

New tasks default to `physical-signoff`. After `eda_begin` freezes the implementation inputs, the engine runs synthesis, physical implementation and independent physical verification. The verdict records `functional_pass: null` for this scope. Select `functional-and-physical` in the confirmed task to also run functional verification against a frozen self-checking testbench or a registered reference. Historical tasks keep their frozen policy. [Agent API](../../docs/en/AGENT_API.md) · [Environment](../../docs/en/EDA_ENVIRONMENT.md)

新任务默认采用 `physical-signoff`，执行综合、物理实现和独立物理验收，功能项记为 `functional_pass: null`。在任务确认时选择 `functional-and-physical`，同时以冻结的自检测试台或已登记参考包执行功能验证。历史任务继续使用其冻结的策略。

For each built-in platform, the verifier audits final setup and hold at its typical corner. KLayout checks the sealed GDSII with the selected platform's DRC and LVS rules. The same LVS workflow writes CDL from the sealed ODB with the selected library, compares the extracted connectivity, and saves `.lvsdb` and a JSON result. Nangate45 uses the repository's [FreePDK45 LVS deck](platforms/nangate45/FreePDK45.lvs) for its well-tie conventions. SKY130HD uses the locked ORFS SKY130HD deck. GF180 uses the locked [GF180MCU-C rules and cell CDL](platforms/gf180/README.md) alongside the implementation image. Foundry signoff is unverified.

The installation check runs a minimal counter. Functional verification uses the contract frozen for the current task. An RTL name or file hash never selects a testbench.

All run outputs, snapshots, reports and checkpoints belong in ignored `.runtime/`. Do not commit them.

### 七步产物目录 / Stage artifacts

每次新尝试在 `attempt-NN/stages/` 建立七个编号目录。按顺序打开每步的 `README.md`，即可查看 `inputs/` 中的冻结输入和上一步交接文件、`outputs/` 中已生成的产物和日志、`scripts/` 中固定版本的入口 Tcl、平台脚本及适用的 Python 或 KLayout 规则。每步的 `manifest.json` 记录文件来源、字节数、SHA-256 和镜像身份。CTS 和布线分别列出，最终交付和独立验收共用第七步。完成状态以实际执行回执和最终 `verdict.json` 为准。

Each new attempt has seven numbered directories under `attempt-NN/stages/`. Its stage index links the frozen inputs and handoff files in `inputs/`, generated results and logs in `outputs/`, and pinned entry scripts, including Tcl, Python and applicable KLayout rules, in `scripts/`. Each manifest records origins, sizes, SHA-256 hashes and the image identity. CTS and routing have separate directories. Delivery and independent acceptance share the last directory. Execution receipts and the final verdict record the outcome.

### ORFS 中间检查点

主流程仍按七个阶段推进。[检查点顺序和参数首次生效位置](implementation-parameters.json)由 Python 引擎和桌面工具共用。串行 Make 在每个原生目标成功后记录文件清单，阶段结束或工具报错时封存仍然完整的产物。每次尝试最多有 25 个恢复点，包括阶段交接和最终交付。只有已完成的主阶段计入审核进度。

- 参数修改用 `eda_repair_policy(repair_changes={...})` 查询。修改工程 Tcl 后，用 `eda_repair_policy(design={config:"orfs.json"})` 比较工作副本和冻结输入。相同路径下的内容变化也会触发检查。
- 模型从 `checkpoint_options.choices` 选取 `baseline_attempt` 和 `checkpoint_stage`，把这两个字段作为 `checkpoint` 交给 `eda_restart`。参数用 `changes`，脚本用 `design` 重新冻结。模型可以选择更早的兼容点。多个修改取最早受影响步骤之前的检查点。
- 引擎复核镜像、控制脚本、输入和证据哈希，记录 `checkpoint-reuse.json`，并在新目录中从相应 Make 目标继续。未声明的额外输入变化要求重新执行。对运行时拼接的 Tcl 路径或参数名，无法确定依赖时应回到最早可能的读取点之前。所有恢复都保留独立验收要求。

### 工程 Tcl、向量功耗与阱层复查

内置 ORFS 的 [orfsTcl 列表](implementation-parameters.json) 对应锁定镜像中 16 个步骤的 32 个前后钩子、11 个专用脚本入口和一个别名。工程在 `orfs.json` 显式指定单个本地文件，例如 `"PRE_DETAIL_ROUTE_TCL": "dir::support/repair.tcl"`。脚本在容器内执行，请只采用可信来源。脚本依赖的其他文件通过 `design.data_files` 一起冻结。路径或内容变化需要重新准备任务输入。引擎先执行内置的前置准备，后执行工程前置脚本。后置钩子按相反顺序组合，保留内置校验。工艺锁定的独占脚本不允许覆盖。`SET_RC_TCL` 映射为这一版 ORFS 实际读取的 `LAYER_PARASITICS_FILE`，两者只能声明一个。

向量功耗的 RTL 预检和门级仿真默认使用 `auto`。可在 `tests/power/workload.json` 中按需指定设置。

```json
{
  "scope": "tb/dut",
  "simulation": {
    "rtl": "auto",
    "gate": "auto",
    "fallback": true,
    "four_state": false,
    "stall_seconds": 180
  }
}
```

`rtl` 和 `gate` 可单独选择 `auto`、`iverilog`、`verilator`，未设置时继承 `power`。自动模式对 16 MiB 以上输入、SystemVerilog RTL、至少 4 MiB 且配有 4 个以上模型的 RTL 优先使用 Verilator，其他情况优先使用 Icarus。四态检查请显式设置 `four_state: true`，使用 Icarus 且禁用回退。自动模式也会识别主测试台中直接调用的 `$isunknown`。仅当工具不可用、编译失败或仿真日志和波形都停止增长时，自动模式才尝试替代工具。测试台报错、未通过自检或波形校验失败均不能靠切换工具通过。各次选择记入 `simulator.json`，功能验收仍遵守独立的验证契约。

Nangate45 的原始 `drc.lyrdb` 包含 `WELL.4` 标记时，引擎在同一份 GDS 上单独关闭多边形切分，原样执行 200 nm 规则，并交叉检查整片扁平化阱层的间距和宽度。仅在 GDS 与规则哈希、顶层、129 类覆盖均通过校验，且两次复查均为零时，才将该项标为 `PASS_VERIFIED`。有效报告另存为 `drc-reviewed.lyrdb`，其他规则标记全部保留。复查失败或证据不足时保留原始违例。可在 `verdict.json` 的 `layout_verification.well_review` 及同目录的 `well-*` 文件中核对证据。
