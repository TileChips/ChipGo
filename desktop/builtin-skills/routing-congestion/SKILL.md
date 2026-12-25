---
name: routing-congestion
description: Diagnose congestion, pin access and long routing operations with comparable probes.
---

# Routing congestion

1. Use `eda_operation`, `eda_state` and `eda_evidence` to distinguish pin access, initial global routing, incremental repair and detailed iterations. Check milestones, exit status and resource use. Heartbeats and growing logs show activity. Confirm convergence with complete statistics.
2. Identify nets and regions. Separate fanout, macro pins, layer capacity, nondefault rules and hold buffering. Compare identical algorithms, checkpoints, iterations and coverage. Prefer full overflow totals and limit conclusions from truncated markers to comparable local trends.
3. Map hotspots to macros and ports. Query `eda_repair_policy` for `MACRO_PLACEMENTS` and `IO_PIN_GROUPS`. Test each independently. For capacity, record a `route_probe` decision with `eda_review` and use `eda_route_probe` for two settings from the same CTS checkpoint. Interpret placement probes that rebuild CTS separately.
4. Use routing guides for diagnosis. Complete detailed routing, extracted STA, electrical checks and independent verification. Record total overflow, elapsed time, artifacts and residual issues.
