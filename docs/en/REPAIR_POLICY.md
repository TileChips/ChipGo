# Task acceptance, repair and recovery

Confirmation fixes both the editing scope and the acceptance requirements. `physical-signoff` checks physical results. `functional-and-physical` also requires the frozen functional contract on RTL and gates. Read the independent verdict in `verdict.json`.

## Task scope

Set the scope with `definition.execution.mode` at confirmation. The default `rtl-and-physical` allows RTL optimization in the isolated work copy under the frozen behavior, interface, latency, and verification contract. An explicit request to keep RTL fixed selects `physical-only`. Backend repairs can address SDC expressions and coverage, tool compatibility, input handoff, placement, congestion, buffering, CTS, or routing within the confirmed scope. Changes to behavior, interfaces, cycle latency, or the agreed timing target require `task_revise` and user confirmation.

The adaptive timing policy permits evidence-based adjustments to the working SDC and implementation period. Readmit with `eda_restart({design,reason})` and rerun from synthesis. The run records the original and applied periods, SDC hashes, and reason. Fixed timing tasks retain the confirmed constraints. An authorized RTL candidate must repeat functional and physical qualification. Attribute failures using actual stage evidence.

## Comparing candidates from one checkpoint

Model-supervised physical runs on local, built-in ORFS with a distinct CTS stage support diagnostic batches. Call `eda_repair_policy({repair_changes:{}})` and choose an entry from `exploration.checkpoints` in the current attempt. The checkpoint must precede the first use of every changed parameter. Synthesis, floorplan, placement, and CTS are valid starting points.

For example, review the current evidence with `eda_review` and use the following `decision` to compare two placement densities. Replace the attempt number with the one in the returned checkpoint.

    {
      "action": "route_probe",
      "reason": "Compare setup slack, area and routing violations at two densities",
      "checkpoint": {"baseline_attempt": 1, "checkpoint_stage": "floorplan"},
      "exploration": {
        "through": "route",
        "candidates": [{}, {"PLACE_DENSITY": 0.58}],
        "parallelism": 2,
        "prune": true
      }
    }

Pass the identical `checkpoint` and `exploration` objects to `eda_route_probe`. An empty parameter map keeps the current configuration. Stop after `floorplan`, `placement`, `cts`, `global_route`, `route`, or `extracted_sta`. The global routing probe stops after the initial global route with a five-iteration limit. Each stage has a timeout of 600 seconds or the configured timeout, whichever is shorter.

Each candidate may change up to three unlocked numeric parameters. ChipGO rejects duplicate effective configurations, including implicit defaults. Run through at least `route` to compare `GRT_CAP_MARGIN_PCT` or `GRT_SLEW_MARGIN_PCT`. The initial global routing probe ends before driver repair.

Batches and individual probes share three candidate slots per attempt. Each candidate runs in an isolated directory and container. The scheduler limits concurrency by CPU and memory and shares remaining core-hours equally among active candidates at each stage. Actual usage is charged by elapsed time and allocated cores.

Input copy and checkpoint restore failures can be retried without consuming actions or candidate slots. After preparation, the batch consumes one action per planned candidate stage, including stages later pruned. If execution is interrupted without a final receipt, repeat `eda_review` and submit the same plan to restart from the sealed checkpoint. This uses the same candidate slots and charges a new set of actions.

Pruning defaults to off. Once all changes have taken effect, the same peer must show better setup slack and a better physical metric with no observed regression at two consecutive stage boundaries. During the first detailed routing round, three consecutive complete iterations can trigger a stop if the violation count stalls or rises, the peer has fewer violations at all three matching iterations, and its CTS timing is no worse. A restart or insufficient data prevents live pruning.

For a batch ending at `global_route`, `comparisons` pairs candidates with matching probe budgets. ChipGO prefers whole-design overflow. Otherwise it uses the latest matching round, iteration, reporting scope and marker count. A pair without matching evidence returns `insufficient_evidence`. Reuse requires the original report digests to match.

Inspect `eda_state.exploration` for progress. Use `eda_repair_policy({repair_changes:{PLACE_DENSITY:0.58}})` to find candidates with the same effective configuration in this attempt. Check completed stages and status in `exploration.matching_candidates` and verified results in `exploration.results`. Failed integrity checks appear in `exploration.invalid` and are excluded from matches. Diagnostic candidates still require a formal run and independent verification before delivery.

## Diagnosing paths and recalling experiments

`analyze_critical_path` returns a `diagnosis` for each reported path. Delay attribution requires OpenSTA incremental delays and matching DEF pins, owners and nets. Cell and net delay shares, logic depth and route detours suggest the next inspection. Only fully observed two-terminal nets use length over span to suggest a detour. Check direct RTL links with `graph_trace_origin`. The Verilog fallback maps only unambiguous top-level instances. Keep fixed RTL unchanged.

`design_summary({input:{section:"relatedExperiments",snapshot}})` returns up to five evaluated experiments from the same design basis, stage and configuration. `hypothesis_propose` also filters by target, metric and overlapping parameters, prioritizing matching changes and evaluation criteria. Independently evaluate each new experiment.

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
| `GRT_CAP_MARGIN_PCT` · `GRT_SLEW_MARGIN_PCT` | After global routing, reserve 0–99% headroom for capacitance or slew repair. Enter an integer. A value of `25` targets 75% of the Liberty limit. |
| `ANTENNA_BUFFER_PORTS` · `ANTENNA_BUFFER_MACRO_OUTPUTS` · `ANTENNA_BUFFER_MACRO_TIES` | On Nangate45, resume from a compatible placement checkpoint. Isolate the affected source classes after CTS. |
| `DRC_CELL_REPLACEMENTS` | On Nangate45, use the reviewed `from`/`to` pairs to replace a standard cell with a functionally equivalent drive variant before global routing. |

Preview a single setting with `eda_repair_policy({repair_changes:{GRT_CAP_MARGIN_PCT:25}})`. The older names `GRT_DESIGN_REPAIR_MAX_CAP_PCT` and `GRT_DESIGN_REPAIR_MAX_SLEW_PCT` take the same headroom percentages. Use only one name per setting across the base configuration and patch. Higher values request more aggressive repair. Signoff still checks extracted parasitics against the original Liberty limits.

For the first antenna retry, use `["*"]` for each affected class in `verdict.json` → `antenna_sources`. This covers pins that may become exposed after rerouting. Use explicit names only when constraints or measured regressions require a narrower selection. [Source classes and verification](FLOW_ADAPTERS.md#native-lvs-and-antenna-repair)

For a spacing violation inside a standard cell, inspect `eda_repair_policy({repair_changes:{}})`. ChipGO checks the KLayout marker against frozen LEF geometry and verifies pins and logic functions against Liberty. After review, pass the returned `candidate.changes` and `candidate.checkpoint` together to `eda_restart`. Reuse the CTS checkpoint from the measured attempt, or an earlier boundary if other changes require it. Recheck placement legality, timing, electrical limits and DRC. Consider excluding the cell and repeating synthesis only if no compatible replacement or checkpoint is available.

<a id="recovery"></a>

## Recovery and external reports

1. Check the run ID, stage and exit status with `eda_state` and `eda_status`. A completed conversation or idle worker cannot establish acceptance.
2. On stage failure, inspect the logs and record `eda_review({phase:"failure"})` before submitting the design and reason to `eda_restart`. Check resources and progress before changing a timeout with `eda_configure` for subsequent runs.
3. Request cancellation through `eda_cancel` and wait for its receipt. Try `eda_recover` after a Host restart. A cancelled, interrupted or closed run with no recorded failure may be replaced with a new input snapshot and a recovery reason. [SSH recovery](SSH_BACKEND.md)
4. Register a report directory in the session project with `eda_register_external({evidence_dir:"rtl2gds"})` or an unbound engine run with `eda_register_external({engine_tag:"tag"})`. Registration preserves the active ORFS binding.

External verdicts are read in order from `04_verify/verdict.json`, root `verdict.json` and `deliverables/verdict.json`. References must stay within the registered directory. Link `metrics.json` and the final GDSII explicitly. The Workbench shows the original clock, status and waivers. An external pass cannot replace independent acceptance against the current task.
