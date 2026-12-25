---
name: cts-hold-repair
description: Diagnose CTS skew, hold and reset release while controlling buffer growth.
---

# CTS and hold repair

1. Compare placement, CTS, global routing and extracted STA with the same SDC and corner. Record clock propagation, endpoint classes, WNS, TNS and violating endpoints. Separate short data paths, clock skew, recovery and removal. Check launch and capture arrival times on representative paths.
2. For feedback to the same register inspect local delay and enable logic first. Global skew changes have limited effect. Record buffer counts, locations and routing cost. Where supported, compare CTS parameters from placement or defer hold repair until global routing provides signal parasitic estimates.
3. Use only checkpoints and controls permitted by `eda_repair_policy`. Change one variable and check short paths, setup, slew, capacitance, buffers and congestion. Keep SDC intact. Gate, pipeline and reset RTL changes require existing permission and behavioral equivalence.
4. Recheck setup, hold, recovery, removal and electrical limits after extraction. Report which repairs actually ran and cite remaining endpoints.
