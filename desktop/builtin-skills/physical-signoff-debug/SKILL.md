---
name: physical-signoff-debug
description: Diagnose routing DRC, layout DRC and LVS failures using the final artifacts.
---

# Physical signoff diagnostics

1. Match GDS, ODB, reference netlist and rule identities for one attempt. Read independent receipts. Separate OpenROAD routing markers, KLayout DRC and LVS results. Distinguish violations from missing reports, bad inputs, extraction errors and timeouts.
2. Group DRC by rule, layer and location. Correlate actual nets and pins in the ODB. Read `antenna_sources` and `measured_repairs` in `verdict.json`. Inspect uncertain mappings before choosing a repair.
3. Check `eda_flow_profiles` for `capabilities.antennaRepairMode`. On Nangate45 use buffer isolation. Pass top-level input names to `ANTENNA_BUFFER_PORTS`, including affected clocks and multi-fanout inputs. Pass normalized `instance/path/pin` names to `ANTENNA_BUFFER_MACRO_OUTPUTS`. Each list accepts `["*"]` for all eligible sources when the evidence justifies broad coverage. Preserve die and core bounds. Recheck legality, timing, electrical load and DRC. Avoid diode insertion on this platform. On diode-capable platforms use their supported repair flow.
4. Report `skipped_non_native` as skipped on Nangate45. For `skipped_drc_failed`, repair KLayout DRC and rerun acceptance including native LVS. For a real mismatch inspect the top, ports, supply and substrate mappings, macro definitions, extraction warnings and first mismatched subcircuit. Geometry or connection changes require a compatible implementation checkpoint and fresh verification.
5. Report before and after matches, rule counts, warnings, skipped checks, timeouts and final input hashes. Cite separate receipts for file generation, routing DRC and independent acceptance.
