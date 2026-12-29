# 任务验收、修复与恢复

任务确认时分别确定修改范围和验收要求。`physical-signoff` 检查物理结果，`functional-and-physical` 还要求使用冻结的功能契约验证 RTL 和门级网表。以独立验收器给出的 `verdict.json` 为准。

## 任务范围

用 `definition.execution.mode` 在确认时确定范围。默认 `rtl-and-physical` 可在隔离工作副本中优化 RTL，并继续满足冻结的功能、接口、延迟和验证约定。用户明确要求不改 RTL 时采用 `physical-only`。后端可在已确认边界内修复 SDC 表达与覆盖、工具兼容、输入传递、布局、拥塞、缓冲、CTS 或布线配置。改变功能、接口、可见拍数或约定的时钟目标须用 `task_revise` 重新确认。

自适应时序策略可以基于证据修改工作版 SDC 和实现周期。用 `eda_restart({design,reason})` 重新准入并从综合执行，保留原始与实际周期、SDC 哈希和修改原因。固定时序任务须保留确认的约束。允许的 RTL 候选需要重复功能与物理验收，失败归因参考实际阶段证据。

## 从同一检查点并行比较方案

本地内置 ORFS 的模型监督物理任务支持候选探测，要求流程单独记录 CTS 阶段。先调用 `eda_repair_policy({repair_changes:{}})`，从 `exploration.checkpoints` 选择本次尝试中已经封存的起点。检查点必须早于所有候选首次使用改动参数的步骤。可从综合、布局规划、布局或 CTS 恢复。

例如，比较原始布局密度和 0.58。先用当前证据调用 `eda_review`，在 `decision` 中填写以下内容。示例中的尝试编号需替换成实际值。

    {
      "action": "route_probe",
      "reason": "比较两种布局密度对时序、面积和布线违规的影响",
      "checkpoint": {"baseline_attempt": 1, "checkpoint_stage": "floorplan"},
      "exploration": {
        "through": "route",
        "candidates": [{}, {"PLACE_DENSITY": 0.58}],
        "parallelism": 2,
        "prune": true
      }
    }

再把完全相同的 `checkpoint` 和 `exploration` 传给 `eda_route_probe`。`{}` 表示保留当前参数。`through` 可以是 `floorplan`、`placement`、`cts`、`global_route`、`route` 或 `extracted_sta`。`global_route` 只做至多 5 轮的初始全局布线。每个候选每阶段上限为任务超时和 600 秒中的较小值。

每个候选最多调整 3 个未锁定的数值参数。同一批次按生效配置去重，包括默认参数。比较 `GRT_CAP_MARGIN_PCT` 或 `GRT_SLEW_MARGIN_PCT` 时，至少运行至 `route`。初始全局布线探测结束时尚未执行驱动修复。

每次尝试的批量探索与单次布线探测共用 3 个候选名额。引擎按 CPU 和内存调整并发数，为每个候选提供独立目录和容器。每阶段开始时，活跃候选平分剩余核时预算，实际用量按分配核数和运行时间结算。

输入复制或检查点恢复失败时，可以重试原计划，不扣动作额度和候选名额。准备成功后，按候选数乘阶段数扣除动作额度，提前剪枝不返还。执行中断且没有最终回执时，重新调用 `eda_review` 后可按原计划从封存检查点重跑。重跑复用原候选名额，重新扣除动作额度。

剪枝默认关闭。启用后，所有改动生效且同一对候选连续两个阶段的可比指标显示一方建立时间裕量和至少一项物理指标更差、其他指标均未改善时，停止该方案。详细布线时只比较首轮中编号一致的最近三次完整迭代。违规数持续更高且未下降、对照的 CTS 时序没有劣势时才会提前终止。检测到布线重启或数据不足时保留候选。

以 `global_route` 结束的批次会在 `comparisons` 中列出候选间的比较。探测预算一致时，优先比较全设计溢出量。否则选取轮次、迭代号、统计范围和标记数都相同的最新样本。找不到可比证据时返回 `insufficient_evidence`。复用前会再次核对原始报告摘要。

通过 `eda_state.exploration` 查看进度。用 `eda_repair_policy({repair_changes:{PLACE_DENSITY:0.58}})` 查询当前尝试中使用相同有效配置的候选。查看 `exploration.matching_candidates` 中的已完成阶段和状态，以及 `exploration.results` 中通过校验的结果。校验失败的回执列入 `exploration.invalid`，不参与匹配。候选仅供诊断，选定参数仍须在主流程中正式运行并独立验收。

## 跨阶段诊断和历史实验

`analyze_critical_path` 返回每条路径的 `diagnosis`。仅在 OpenSTA 给出逐段增量、且 DEF 能核对引脚归属和连线时拆分逻辑及连线延迟。建议优先检查的对象由延迟占比、逻辑深度和连线绕行程度决定。只有连接信息完整的两端网络才使用总线长与跨度的比值提示绕行。通过 `graph_trace_origin` 核对 RTL 位置。回退到 Verilog 网表时，仅采用无歧义的顶层实例映射。固定 RTL 的任务只允许修改物理实现。

`design_summary({input:{section:"relatedExperiments", snapshot}})` 最多返回 5 个相同设计条件、阶段和配置的已评估实验。`hypothesis_propose` 还会按目标和修改项筛选，优先给出改动及评判条件相同的历史结果。新实验仍需重新验证。

## 默认额度

| 项目 | 默认值 | 配置 |
| --- | --- | --- |
| 物理尝试 | 10 次，含首次 | `max_attempts`，1–1000 |
| 自动执行动作 | 100 次 | `autopilot_actions`，1–1000 |
| 工具协议重试 | 每步额外 2 次、每回合 6 次 | `protocol_retries`，0–5 · `protocol_retries_per_turn`，0–20 |
| 物理阶段时限 | 7200 秒 | `eda_configure({timeout:...})` 或 `eda_begin.timeout`，30–86400 秒 |
| 功能子进程时限 | 契约所定时限，未指定时用 300 秒 | `eda_begin.functional_timeout`，300–14400 秒 |

尝试与动作额度按任务版本累计，包含恢复运行。准备脚本不占用物理尝试额度。将 `max_attempts` 和 `autopilot_actions` 放在 `task_propose.definition.execution`。阶段时限用秒传给 `eda_begin.timeout`。功能时限不能缩短冻结契约的要求。

```json
{"execution":{"mode":"physical-only","max_attempts":10,"autopilot_actions":100}}
```

用 `eda_repair_policy({})` 查询策略。对额度的更改，例如 `eda_repair_policy({changes:{max_attempts:12}})`，需转交用户实际确认，下一次运行采用调整后的累计额度。可通过 `definition.execution.cost_budget` 限制实际耗时、EDA 核时及模型用量，默认不设成本上限。工作额度耗尽后，仅可用 `reserve` 执行已就绪的验收、功耗测量及签核评审。模型输入和缓存用量在请求结束时结算。

## 失败诊断与修复参数

工具崩溃、非法 JSON、缺少数据、SDC 错误及工具不兼容先按输入或流程问题诊断。阅读 `eda_state`、`eda_evidence`、`task_attempts` 及原始报告。用独立验收的状态和收据判断交付结果。

| 状态 | 含义 |
| --- | --- |
| `needs_diagnosis` | 需要检查输入、工具或环境证据 |
| `budget_exhausted` | 当前任务已用完配置额度，保留证据待评审 |
| `scope_blocked` | 自动修复器已用尽准入范围内的可用假设 |
| `rtl_candidate_required` | 已允许 RTL 修改的任务需要评估结构性候选，仍须复验 |
| `accepted` | 独立验收通过 |

停止实现或完成失败评审后，可用 `eda_recover({run,resume:true})` 恢复符合条件的运行或重用封存检查点。恢复会重查冻结输入、工具链与检查点收据。可用 `baseline_attempt` 明确选择同一运行内已完成失败评审的尝试。发生内存耗尽时，`swap_mib` 可申请本次运行使用现有宿主 swap，最多为可用容量的一半。通过 `eda_repair_policy({parameters:[...]})` 检查参数范围、受影响的最早阶段及检查点失效条件。

| 修复参数 | 生效阶段与用途 |
| --- | --- |
| `CELL_PAD_IN_SITES_GLOBAL_PLACEMENT` · `CELL_PAD_IN_SITES_DETAIL_PLACEMENT` | 从布局阶段重新执行，按布局站点为全局或详细布局预留单元左右间距。 |
| `GPL_TIMING_DRIVEN=0` | 从布局阶段关闭全局布局时序驱动，用于核对可布线性。布线后仍执行 STA。 |
| `GRT_CAP_MARGIN_PCT` · `GRT_SLEW_MARGIN_PCT` | 全局布线后，为电容或转换时间修复预留 0–99% 的余量。填写整数。填 `25` 表示目标为 Liberty 限值的 75%。 |
| `ANTENNA_BUFFER_PORTS` · `ANTENNA_BUFFER_MACRO_OUTPUTS` · `ANTENNA_BUFFER_MACRO_TIES` | Nangate45 可从兼容的布局检查点恢复，在 CTS 后按违规来源类别插入隔离缓冲。 |
| `DRC_CELL_REPLACEMENTS` | Nangate45 在全局布线前按经过评审的 `from`/`to` 对，将标准单元替换为逻辑功能相同、驱动强度不同的型号。 |

用 `eda_repair_policy({repair_changes:{GRT_CAP_MARGIN_PCT:25}})` 预览单个参数。旧名称 `GRT_DESIGN_REPAIR_MAX_CAP_PCT` 和 `GRT_DESIGN_REPAIR_MAX_SLEW_PCT` 同样表示余量百分比。基础配置与本次改动合并后，每项只保留一种写法。数值越大，修复力度越高。签核仍以提取的寄生参数和原始 Liberty 限值为准。

首次修复天线时，根据 `verdict.json` 中的 `antenna_sources`，对每个受影响类别优先填 `["*"]`，覆盖重新布线后可能出现违规的其他引脚。仅在约束或实测回退要求缩小范围时逐项指定。[来源分类与复验](FLOW_ADAPTERS.md#原生-lvs-和天线修复)

若 KLayout 将间距违规定位到标准单元内部，先调用 `eda_repair_policy({repair_changes:{}})` 检查候选方案。ChipGO 依据冻结的 LEF 核对单元几何，再按 Liberty 核对引脚与逻辑功能。评审后，将返回的 `candidate.changes` 和 `candidate.checkpoint` 一起交给 `eda_restart`，复用出现该违规的同一次尝试的 CTS 检查点。若合并其他修改，按最早受影响的阶段选择更早的检查点。重新检查布局合法性、时序、电气限制和 DRC。只有缺少兼容替换方案或检查点时，才考虑排除该型号并重新综合。

<a id="recovery"></a>

## 运行恢复与外部报告

1. 用 `eda_state` 和 `eda_status` 核对阶段、运行 ID 和实际退出状态。对话结束或工作进程空闲均不能证明设计通过验收。
2. 阶段失败后读取日志，用 `eda_review({phase:"failure"})` 保存诊断，再提交 `eda_restart` 所需的设计和原因。超时后先核对资源和阶段进度。`eda_configure` 调整后续运行的时限。
3. 用 `eda_cancel` 请求停止运行并等待回执。重启 Host 后先尝试 `eda_recover`。已取消、中断或关闭且没有失败记录的运行，可在说明原因后建立新的输入快照。[SSH 恢复](SSH_BACKEND.md)
4. 在对话工程中，用 `eda_register_external({evidence_dir:"rtl2gds"})` 登记已有报告，或用 `eda_register_external({engine_tag:"tag"})` 登记尚未绑定的引擎运行。登记不会覆盖当前 ORFS 绑定。

外部报告按 `04_verify/verdict.json`、根目录 `verdict.json`、`deliverables/verdict.json` 的顺序读取。报告引用必须位于登记目录内。建议显式引用 `metrics.json` 和最终 GDSII。工作台展示原报告的时钟、状态与豁免项。外部报告即使标记为通过，也不能替代当前任务的独立验收。
