---
name: checkpoint-recovery
description: Recover interrupted, failed or timed-out stages at the latest valid checkpoint.
---

# Checkpoint recovery

1. Check `eda_operation` for active work, termination, cancellation or delayed delivery. Inspect attempts and sealed checkpoints with `eda_state` and verify inputs and receipts with `eda_evidence`. Save the operation ID and yield until notified while work is active.
2. For ORFS, call `eda_repair_policy(repair_changes={...})` with every proposed parameter, or `eda_repair_policy(design={config:"orfs.json"})` with the selected project config after editing Tcl. Check `first_use` and `choices`. Select a sealed boundary before the earliest affected step. For example, CAP_MARGIN permits global_place and PRE_DETAIL_ROUTE_TCL permits global_route. Choose an earlier point if a script reads another setting or evidence implicates an upstream step. Use a fresh admission for changed RTL, libraries or SDC.
3. Record the failure and expected gain with `eda_review`. Submit the smallest change via `eda_restart`. Choose `checkpoint` for recovery or `comparison` with an explicit hypothesis for a controlled experiment. Pass only `{baseline_attempt,checkpoint_stage}` as `checkpoint`, with `changes` for parameters or `design` for Tcl. Explain the boundary choice in `reason`. Resume the enclosing main stage from the returned review phase. Require new evidence or a testable change before repeating a failure.
4. Review each new stage receipt. Record source checkpoints, skipped stages and residual risks. If budget or capabilities run out, preserve artifacts and report verified facts and the smallest remaining gap.
