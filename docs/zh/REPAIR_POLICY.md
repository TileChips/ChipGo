# 验收与修复策略

本策略适用于 ChipGO v0.1.0。Windows、Ubuntu 和 macOS 共用相同的任务范围、预算和独立验收规则。本机和 SSH 执行使用确认时选定的目标。

## 任务范围

用 `definition.execution.mode` 在确认时确定范围。默认 `rtl-and-physical` 可在隔离工作副本中优化 RTL，并继续满足冻结的功能、接口、延迟和验证约定。用户明确要求不改 RTL 时采用 `physical-only`。后端可在已确认边界内修复 SDC 表达与覆盖、工具兼容、输入传递、布局、拥塞、缓冲、CTS 或布线配置。改变功能、接口、可见拍数或约定的时钟目标须用 `task_revise` 重新确认。

自适应时序策略可以基于证据修改工作版 SDC 和实现周期。用 `eda_restart({design,reason})` 重新准入并从综合执行，保留原始与实际周期、SDC 哈希和修改原因。固定时序任务须保留确认的约束。允许的 RTL 候选需要重复功能与物理验收，失败归因参考实际阶段证据。

## 默认额度

| 项目 | 默认值 | 配置 |
| --- | --- | --- |
| 物理尝试 | 10 次，含首次 | `max_attempts`，1–1000 |
| 自动执行动作 | 100 次 | `autopilot_actions`，1–1000 |
| 工具协议重试 | 每步额外 2 次、每回合 6 次 | `protocol_retries`，0–5 · `protocol_retries_per_turn`，0–20 |
| 物理阶段时限 | 7200 秒 | `eda_configure({timeout:...})` 或 `eda_begin.timeout`，30–86400 秒 |
| 功能子进程时限 | 合同所定时限，未指定时用 300 秒 | `eda_begin.functional_timeout`，300–14400 秒 |

尝试与动作额度按任务版本累计，包含恢复运行。准备脚本不占用物理尝试额度。将 `max_attempts` 和 `autopilot_actions` 放在 `task_propose.definition.execution`。阶段时限用秒传给 `eda_begin.timeout`。功能时限不能缩短冻结合同的要求。

```json
{"execution":{"mode":"physical-only","max_attempts":10,"autopilot_actions":100}}
```

用 `eda_repair_policy({})` 查询策略。对额度的更改，例如 `eda_repair_policy({changes:{max_attempts:12}})`，需转交用户实际确认，下一次运行采用调整后的累计额度。可通过 `definition.execution.cost_budget` 限制墙钟、EDA 核时及模型用量，默认不设成本上限。工作额度耗尽后，仅可用 `reserve` 执行已就绪的验收、功耗测量及签核评审。模型输入和缓存用量在请求结束时结算。

## 诊断和恢复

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
| `CELL_PAD_IN_SITES_GLOBAL_PLACEMENT` · `CELL_PAD_IN_SITES_DETAIL_PLACEMENT` | 从布局阶段 重新执行，按布局站点 为全局或详细布局预留单元左右间距。 |
| `GPL_TIMING_DRIVEN=0` | 从布局阶段 关闭全局布局时序驱动，用于核对可布线性。布线后仍执行 STA。 |
| `GRT_DESIGN_REPAIR_MAX_CAP_PCT` · `GRT_DESIGN_REPAIR_MAX_SLEW_PCT` | 从布线阶段 重新执行，设置 0–99 的整数百分比为驱动修复留出裕量。验收仍检查实际 SPEF 和 Liberty 限值。 |

[本地 API](AGENT_API.md) · [流程适配](FLOW_ADAPTERS.md) · [工作台恢复](WORKBENCH-RECOVERY.md)
