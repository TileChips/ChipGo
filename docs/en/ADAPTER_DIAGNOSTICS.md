# Script adapter admission, diagnostics, and recovery

Before creating a script-flow run, the source Host checks the execution environment. Under the same execution account, concurrent checks for the same frozen configuration share a single probe. Successful results are reusable for 120 seconds and failures back off for 30 seconds. The failure receipt's `retryAfterEpoch` uses Unix seconds. Changes to technology files or registered server scripts invalidate the cache. Set `CHIPGO_PROBE_CACHE` on the execution host to choose the account's cache directory.

## Site adapters

Register tools using `preflight` and `command` argument arrays. Preflight verifies the actual installation and reports the expected version. A tool that requires site authorization can use `licenseProbe` to check service availability when a stage starts. A routing adapter can declare the following fields.

```json
{
  "licenseProbe": ["{python}", "{script}", "--check-access"],
  "licenseTimeoutSeconds": 120,
  "minimumSeconds": 60,
  "diagnosticLogs": ["route.log", "connectivity.rpt"],
  "diagnosticParsers": {"route.log": "vendor", "connectivity.rpt": "report"},
  "repairParameters": {"REMOVE_FILLERS": {"type": "integer", "min": 0, "max": 1}},
  "probeCommand": ["{python}", "{script}", "--route-probe"]
}
```

`minimumSeconds` is the minimum time budget required before launch. The returned `executionSummary.budget` includes the stage limit, project deadline, remaining wall time and core-hours, and the source of the limit. Unset project budget dimensions are empty. The remote job's `steps[].budget` records the allowance at registration. Adapters in the same stage share its deadline.

A site wrapper receives validated parameters in the request's `parameters` object and applies them to the tool. The example setting removes filler cells before a post-route hold ECO, then restores them, connects power, checks connectivity, and repeats signoff before delivery. Execution restarts at the stage that owns the changed parameter. Read registered parameters with `eda_repair_policy`, review the failure evidence, and start a new attempt with `eda_restart`. An optional routing probe runs in an isolated directory against the same attempt's sealed CTS handoff. It returns metrics and source reports through `result.json`. Identical checkpoints and parameters reuse a published probe receipt.

For a ROM-bearing imported netlist, synthesis and signoff adapters can declare `memoryImages`, for example `{"hex/weight_l1.hex":"compiled_weight_l1"}`. The target role refers to the exact, hash-pinned memory file used to generate the netlist. The runner compares the frozen input with that source and records `memory-inputs.json`. The task contract also checks logical equivalence and layout consistency. After generating `reference.sp`, a site LVS wrapper can call `spice_inputs.validate_reference(reference, libraries)` to report file and line locations for undefined subcircuits before starting LVS.

## Read the evidence

The `eda_evidence` stage receipt records the first registered tool error, report line, source location, and hash. Read the same log in pages with `eda_read(evidence_id, offset, limit)`. The wrapper and underlying tool have separate exit codes. For routing diagnosis, use DEF geometry, the detailed-routing log, and connectivity reports from the same candidate. `checkCoverage` records the antenna-count coverage supported by the signoff evidence. A passing verdict requires reports that are present, nonempty, and match their recorded identities.
