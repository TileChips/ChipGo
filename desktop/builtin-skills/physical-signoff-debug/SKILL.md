---
name: physical-signoff-debug
description: Diagnose routing DRC, layout DRC and LVS failures using the final artifacts.
---

# Physical signoff diagnostics

1. Match GDS, ODB, reference netlist and rule identities for one attempt. Read independent receipts. Separate OpenROAD routing markers, KLayout DRC and LVS results. Distinguish violations from missing reports, bad inputs, extraction errors and timeouts.
2. Group DRC by rule, layer and location. Correlate actual nets and pins in the ODB. For antenna violations inspect wire length, layers and victim inputs. Evaluate supported layer changes or input buffers and check timing and electrical cost. Gather evidence for uncertain mappings.
3. For LVS compare the top, ports, supply and substrate mappings, macro definitions and first mismatched subcircuit. Investigate extraction and connectivity warnings. An isolated rule or tool correction may reuse the final layout. Geometry or connection changes require a compatible implementation checkpoint and fresh verification.
4. Report before and after matches, rule counts, warnings, timeouts and final input hashes. Cite separate receipts for file generation, routing DRC and independent acceptance.
