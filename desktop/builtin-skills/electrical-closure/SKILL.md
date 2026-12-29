---
name: electrical-closure
description: Resolve transition, capacitance and fanout violations using measured loads.
---

# Electrical closure

1. Obtain electrical reports from one attempt with `eda_evidence` and `eda_read`. Confirm corner and parasitic source. Compare limits and measurements by driver, pin, loads and wire length. Distinguish wire capacitance, input capacitance and fanout. Only explicitly unset constraints are inapplicable.
2. Consult `eda_repair_policy`. When violations appear after SPEF extraction compare the same pins under global routing estimates. Use `GRT_CAP_MARGIN_PCT` and `GRT_SLEW_MARGIN_PCT` for headroom after global routing. To target 75% of the limit enter 25. The legacy `GRT_DESIGN_REPAIR_MAX_*_PCT` fields also take headroom. Keep one spelling per setting. Check final results against the original Liberty limits.
3. For a single driver check stronger cells with matching function and pins. For dispersed or high-fanout loads consider clustered buffers. Check upstream capacitance, minimum delay, routing channels and power connections.
4. Record evidence, expected gain and acceptable regressions in `eda_review`. Reuse the latest valid checkpoint, legalize, route and extract as necessary. Compare electrical counts, worst margins, setup, hold, buffers and congestion. Require explicit zero counts for applicable checks across the chip. Mark missing reports unverified.
