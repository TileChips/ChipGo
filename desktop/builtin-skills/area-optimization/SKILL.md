---
name: area-optimization
description: Reduce area while preserving behavior, throughput, interface latency and timing.
---

# Area optimization

1. Confirm the specification and baseline with `task_memory`. Use `eda_run_report`, `eda_inspect` and `project_read` to locate large logic cones. Record standard-cell, core and die areas separately with units.
2. Test one hypothesis per run. Check redundancy, unused bits, constant propagation, resource sharing and memory inference. Prove signed ranges, truncation and overflow from the specification. Sharing that changes latency or throughput requires revised user requirements.
3. Keep frozen designs and acceptance conditions intact. Use `project_edit` or `project_write` on the work copy and preserve prior hashes. Log evidence with `task_note`. For approved RTL changes run `eda_functional`, independent frozen checks and equivalence checking where available.
4. For a verified ORFS baseline start a candidate with `eda_begin` and `rerun_reason`. Use `eda_restart` for failures. Keep fixed macro boundaries. Reducing `CORE_UTILIZATION` can enlarge the core.
5. Run `eda_verify` and compare verified runs with `eda_compare` at the same stage, library, corner and clock. Separate logic savings from taps, antenna cells, clock buffers and inverters, timing repair and wire length. Check final area, setup, hold and congestion. Compare power only with comparable activity and `eda_power` reports.
6. Report absolute and relative changes, functional evidence, timing, artifact tags and unmet limits. Record failed experiments and retain the baseline without a measured gain.
