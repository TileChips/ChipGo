---
name: power-analysis
description: Check activity, corners and units for vector-based and vectorless power analysis.
---

# Power analysis

1. Read `task_memory`, `eda_run_report` or `eda_inspect` to identify the task version, netlist, clocks, library corners and parasitics. If routed artifacts are missing, explain the prerequisite and proceed within the authorized scope.
2. Native physical signoff without a workload uses a vectorless estimate. For workload analysis or power optimization prepare `tests/power/tb.sv` before admission. Derive transactions and the measurement window from the specification or native tests. Generate VCD from the final gate netlist. Verify `measurement_type=gate_vcd`, `scope`, `window`, `annotation`, waveform and netlist hashes, including any unmatched pins.
3. Use `attachment_info`, `attachment_parse` or `project_run` to inspect supplied VCD/SAIF format, hierarchy, timescale, duration, reset fraction and annotation coverage. Use supported `eda_power` parameters only. Confirm from the report which activity was applied. Label default activity as a vectorless estimate.
4. Verify total, internal, switching and leakage power, units, orders of magnitude, unmapped cells and warnings. Report unavailable measurements as unassessed. Do not infer a corner from `metrics.power__total`. Run `eda_power` before a numeric review and quote exact values and full corner names.
5. Match period, voltage, temperature, corner set, activity and stage. Use `eda_compare` for worst-case and per-corner component deltas. If `powerComparable=false`, explain why and omit improvement rates. Vectorless estimates cannot establish workload power or energy per operation. Verify behavior, throughput and clock constraints after gating or operand isolation.
6. Report totals and components with units, conditions, paths, gaps and differences. Link versions and evidence in `task_note`.
