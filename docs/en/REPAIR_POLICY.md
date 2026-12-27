# Task acceptance, repair and recovery

Confirmation fixes both the editing scope and the acceptance requirements. `physical-signoff` checks physical results. `functional-and-physical` also requires the frozen functional contract on RTL and gates. Read the independent verdict in `verdict.json`.

## Task scope

Set the scope with `definition.execution.mode` at confirmation. The default `rtl-and-physical` allows RTL optimization in the isolated work copy under the frozen behavior, interface, latency, and verification contract. An explicit request to keep RTL fixed selects `physical-only`. Backend repairs can address SDC expressions and coverage, tool compatibility, input handoff, placement, congestion, buffering, CTS, or routing within the confirmed scope. Changes to behavior, interfaces, cycle latency, or the agreed timing target require `task_revise` and user confirmation.

The adaptive timing policy permits evidence-based adjustments to the working SDC and implementation period. Readmit with `eda_restart({design,reason})` and rerun from synthesis. The run records the original and applied periods, SDC hashes, and reason. Fixed timing tasks retain the confirmed constraints. An authorized RTL candidate must repeat functional and physical qualification. Attribute failures using actual stage evidence.

## Default budgets

| Budget | Default | Configuration |
| --- | --- | --- |
| Physical attempts | 10 including the first | `max_attempts`, 1–1000 |
| Automatic actions | 100 | `autopilot_actions`, 1–1000 |
| Tool protocol retries | 2 additional retries per step and 6 per turn | `protocol_retries`, 0–5 · `protocol_retries_per_turn`, 0–20 |
| Physical stage timeout | 7200 seconds | `eda_configure({timeout:...})` or `eda_begin.timeout`, 30–86400 s |
| Functional subprocess timeout | Contract value or 300 seconds | `eda_begin.functional_timeout`, 300–14400 s |

Attempts and actions accumulate per task version, including recovery runs. Preparation scripts do not consume a physical attempt. Set `max_attempts` and `autopilot_actions` under `task_propose.definition.execution`. Pass the per-stage timeout to `eda_begin.timeout` in seconds. A functional timeout cannot shorten the frozen contract budget.

```json
{"execution":{"mode":"physical-only","max_attempts":10,"autopilot_actions":100}}
```

Read policy with `eda_repair_policy({})`. A change such as `eda_repair_policy({changes:{max_attempts:12}})` requires a real user confirmation and applies the revised cumulative allowance to subsequent work. Optional `definition.execution.cost_budget` limits wall time, EDA core-hours, and model usage. Cost limits are disabled by default. When work allowance runs out, `reserve` funds only ready final verification, power measurement, and signoff review. Input and cache usage settles when a model call returns.

## Failure diagnosis and repair parameters

Diagnose crashes, malformed JSON, missing inputs, SDC faults, and tool incompatibility as input or workflow issues first. Read `eda_state`, `eda_evidence`, `task_attempts`, and the source reports. Use independent acceptance state and receipts to determine delivery status.

| State | Meaning |
| --- | --- |
| `needs_diagnosis` | Inspect input, tool, or environment evidence |
| `budget_exhausted` | The configured task allowance is spent and evidence remains available |
| `scope_blocked` | The repairer has exhausted eligible in-scope hypotheses |
| `rtl_candidate_required` | An RTL-authorized task needs evaluation of a structural candidate followed by qualification |
| `accepted` | Independent acceptance passed |

After stopping implementation or reviewing a failure, use `eda_recover({run,resume:true})` to reconnect to an eligible run or reuse a sealed checkpoint. Recovery rechecks frozen inputs, toolchain, and checkpoint receipts. Use `baseline_attempt` to select an earlier reviewed attempt in the same run. After memory exhaustion, `swap_mib` can request existing host swap for the run, capped at half the available swap. Use `eda_repair_policy({parameters:[...]})` to inspect ranges, the first affected stage, and checkpoint invalidation.

| Repair parameters | Stage and use |
| --- | --- |
| `CELL_PAD_IN_SITES_GLOBAL_PLACEMENT` · `CELL_PAD_IN_SITES_DETAIL_PLACEMENT` | Restart at placement and reserve sites on each side of cells during global or detailed placement. |
| `GPL_TIMING_DRIVEN=0` | Restart at placement with timing-driven global placement disabled to check routability. Post-route STA still runs. |
| `GRT_DESIGN_REPAIR_MAX_CAP_PCT` · `GRT_DESIGN_REPAIR_MAX_SLEW_PCT` | Restart at routing with integer headroom of 0–99 percent for driver repair. Acceptance checks the extracted SPEF against Liberty limits. |

<a id="recovery"></a>

## Recovery and external reports

1. Check the run ID, stage and exit status with `eda_state` and `eda_status`. A completed conversation or idle worker cannot establish acceptance.
2. On stage failure, inspect the logs and record `eda_review({phase:"failure"})` before submitting the design and reason to `eda_restart`. Check resources and progress before changing a timeout with `eda_configure` for subsequent runs.
3. Request cancellation through `eda_cancel` and wait for its receipt. Try `eda_recover` after a Host restart. A cancelled, interrupted or closed run with no recorded failure may be replaced with a new input snapshot and a recovery reason. [SSH recovery](SSH_BACKEND.md)
4. Register a report directory in the session project with `eda_register_external({evidence_dir:"rtl2gds"})` or an unbound engine run with `eda_register_external({engine_tag:"tag"})`. Registration preserves the active ORFS binding.

External verdicts are read in order from `04_verify/verdict.json`, root `verdict.json` and `deliverables/verdict.json`. References must stay within the registered directory. Link `metrics.json` and the final GDSII explicitly. The Workbench shows the original clock, status and waivers. An external pass cannot replace independent acceptance against the current task.
