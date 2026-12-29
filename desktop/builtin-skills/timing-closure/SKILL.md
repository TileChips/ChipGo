---
name: timing-closure
description: Diagnose setup and hold with STA and select a repair under the confirmed SDC policy.
---

# Timing closure

1. Use `task_memory`, `eda_run_report` or `eda_inspect` to collect period, SDC, corners, setup and hold WNS/TNS, failing endpoints and critical paths from one version. Separate synthesis estimates, placement estimates and post-route extraction.
2. Audit clock definitions, I/O delays, uncertainty, unconstrained paths and exception provenance. Reject apparent gains from missing constraints or incorrect false paths. When the task explicitly permits adapting the period, use measured setup slack to choose a longer period, update both configuration and SDC and restart synthesis with `eda_restart(design, reason)`. Preserve clock and I/O coverage. Report both periods and the reason. Keep fixed SDC, hard frequency targets and evaluation conditions unchanged. Diagnose hold, congestion and DRC separately.
3. Separate cell and wire delay, logic depth, fanout, congestion and long crossings. Test a single supported change to logic, buffering or placement. Verify interface latency before pipelining. Requirement changes need explicit approval and `task_revise`.
4. Check setup, hold, slew and capacitance separately. Match stage and signoff corner in `timing_evidence`. Use `repair_observation` to confirm loaded corners and repair steps. Trace endpoints, nets and loads with `electrical_diagnosis`. For Nangate45 antenna repairs prefer `["*"]` for each affected class in `antenna_sources`. Use `ANTENNA_BUFFER_PORTS` for inputs, `ANTENNA_BUFFER_MACRO_OUTPUTS` for macro outputs and `ANTENNA_BUFFER_MACRO_TIES` for tie-driven macro inputs. Recheck clock paths, slew and hold after buffering. Use diodes only on platforms with `antennaRepairMode=diode`. Link hypothesis, reports, change and tag in `task_note`. Follow the pinned tool schema and use `eda_advance` to continue.
5. Compare setup, hold, TNS, counts, area and behavior under identical conditions. Report residual paths and unsuccessful experiments.

## Backend feedback to RTL

Read actual endpoint types in `timing_diagnosis`. Aggregate hold and setup can include removal and recovery. Review reset release, constraint provenance and measured clock/reset trees. Automatic hold escalation and RTL handoff are suppressed for observed reset-release failures.

Consult `eda_repair_policy` for scope and budget. `physical_only_scope_exhausted` describes limits of the current hypotheses. It grants no RTL authority and proves no infeasibility. Preserve frozen RTL for physical-only tasks. Continue viable physical repairs within budget. Stop repeated sweeps when fanout persists without a viable change or the budget runs out.

Act on `frontend_feedback.status=rtl_revision_required` only with existing RTL permission. Inspect failing corners, buffer trees, hashes, history and location hints in `rtl-feedback.json`. Confirm source-level hypotheses against logic, timing paths and synthesized nets. Record evidence, proposed cause, change, predicted effect, preserved behavior and retest in `task_note`.

For grouped or local reset and enable controls or valid-bit masking, prove reset flush, unwritten reads, release, backpressure and first output. Check arithmetic width, mux depth and sharing against measured setup delay. Investigate skew and short data paths before hold repair. Avoid uncontrolled RTL delay chains.

Edit the work copy, run frozen functional tests and call `eda_begin(design, recovery_reason, autonomous=true)`. For a single-variable experiment preserve SDC, clocks, interface and tests. Already authorized implementation work needs no new approval. On `rtl_analysis_recommended`, retain the accepted baseline and use `rerun_reason` for a candidate within the optimization budget. Repeat synthesis, gate regression, routing, all-corner STA, DRC, applicable native LVS, antenna, power and independent acceptance. Keep prior evidence and compare PPA only under matching conditions. Retain the baseline if results do not improve.
