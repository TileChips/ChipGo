# Physical flow adapters

A flow profile binds the technology, tools, and independent verifier to a selectable ID. Choose a built-in technology in Spec or set `flowProfile` in the project's `chipgo-flow.json`. An explicitly requested profile takes precedence. Confirmation freezes the profile. Restart at synthesis when changing technology.

| Profile | PDK | Standard-cell library | Default timing corner |
| --- | --- | --- | --- |
| `orfs` | [`nangate45`](../../engine/chipgo_engine/platforms/nangate45/README.md) | `NangateOpenCellLibrary` | typical |
| `orfs-sky130hd` | [`sky130hd`](../../engine/chipgo_engine/platforms/sky130hd/README.md) | `sky130_fd_sc_hd` | TT, 1.80 V, 25 °C |
| `orfs-gf180` | [`gf180`](../../engine/chipgo_engine/platforms/gf180/README.md) | `gf180mcu_fd_sc_mcu9t5v0` | TC / TT, 5.0 V, 25 °C |

All built-in profiles require finite, nonnegative setup and hold slack at the selected corner, clean routing and KLayout DRC, antenna checks and electrical checks. Consult `eda_flow_profiles` for `capabilities.nativeLvs` and `capabilities.antennaRepairMode`. GF180 uses GF180MCU-C / 5LM / 9K. Full-chip density uses a separate runset. [GF180 rule sources](../../engine/chipgo_engine/platforms/gf180/README.md)

## Register and run an example

Set `CHIPGO_FLOW_REGISTRY` to an absolute path maintained by an administrator before starting the source Host. Launch the repository example from `desktop/`.

```powershell
$env:CHIPGO_FLOW_REGISTRY = (Resolve-Path examples/flow/registry.json).Path
npm start
```

```bash
CHIPGO_FLOW_REGISTRY="$(pwd)/examples/flow/registry.json" npm start
```

Use `eda_flow_profiles({})` to list available flows. Pass `flowProfile:"script-demo"`, the period, and `acceptance:"physical-signoff"` in `task_propose.definition`. After confirmation, call `eda_begin` and use `attempt-01/input-lock.json` as initial review evidence. Use `eda_review`, `eda_advance`, and `eda_evidence` at each stage. Call `eda_verify` or advance to verification, then read `verdict.json`. Run `npm run test:flow-profiles` to exercise the example API flow. [Example registry](../../desktop/examples/flow/registry.json) · [Example adapter](../../desktop/examples/flow/adapter.py) · [Local API](AGENT_API.md) The demo returns `TEST_ONLY` and exercises the interface without qualifying a design.

| Stage ID | Responsibility |
| --- | --- |
| `synthesis` | Synthesis and constraint handoff |
| `floorplan` | Floorplan and power planning |
| `placement` | Placement and legalization |
| `cts` | Clock tree synthesis |
| `route` | Global and detailed routing |
| `extracted_sta` | Parasitic extraction and STA |
| `signoff` | Signoff checks and deliverables before independent acceptance |

## Tool registry and placement

| Entry | Contract |
| --- | --- |
| `technologies` | Declare PDK, library, corners, artifact roles, and absolute paths on the execution host. Pin the SHA-256 of production technology files. |
| `adapters` | Declare version, inputs, outputs, preflight, and command. Commands use argv arrays. Preflight checks the actual tool version and license. Optional `cores` supplies the concurrency for CPU accounting and defaults to 1. |
| `script` | Resolve the script relative to the registry. The Host snapshots and hashes it. Standalone argv entries `{script}` and `{python}` resolve to the frozen script and the worker's Python. |
| `profiles` | Bind a technology, ordered stage adapter lists, an independent verifier, and an execution environment. All stages use the same target. |

The registry format is shared across the three desktop targets. Local built-in flows share the pinned Linux image. A custom `native` adapter executes on the Host and needs that system's Python and tools. Use `ssh` with `sshTarget` for a registered remote environment. [Environment setup](EDA_ENVIRONMENT.md) · [SSH backend](SSH_BACKEND.md)

`script-alternate` demonstrates a single-stage substitution. `extracted_sta:["extract","sta"]` chains SPEF extraction and STA. Register explicit conversions for incompatible artifacts and use vendor- and compatibility-specific format IDs for proprietary databases.

### Adapter boundaries and constraints

Registered flows use the frozen profile for preflight, stage execution and checkpoint recovery. The desktop Host and controller load tools by profile. Registered snapshots, idle recovery and SSH workers run without the ORFS image lock, technology directories or built-in Tcl. `eda_environment` runs the selected adapter preflight. The `input-admission` scope of `eda_config_check` covers project inputs only. A memory status of `unverified` leaves memory mapping open.

Generated SDC uses the registered technology's own `defaultDriver`, for example `["DRV_X2", "Q"]`. If omitted, the template assumes a 0.15 ns transition on data inputs using `set_input_transition`. Supply a project SDC for a specific driver or slew. Matching a built-in PDK name does not import its driver.

History and optimization views read measurements and reports from stage receipts. Independent acceptance requires all frozen timing corners. A `TEST_ONLY` result cannot pass acceptance. The built-in ORFS flow retains its Tcl, checkpoint names, ODB export and KLayout verification. Register the corresponding capabilities explicitly for other tools.

### Reviewing measurements and requesting repairs

`engine/chipgo_engine/flow-providers.json` lists reserved profile names and the files required in registered snapshots. Include new engine dependencies in `engine/runner/engine-inventory.json` as well. Built-in flows verify the selected image, technology and scripts. Registered profiles cannot shadow built-in names.

- Review checks the input lock, tool identity, checkpoint, completed stage receipt and report hashes. Setup and hold come from the same timing stage. Missing observations remain unknown. Registered power measurements do not require a built-in power command.
- `eda_repair_candidates` compares traceable observations by stage and corner set. `eda_repair_policy` exposes the registered parameters and applicable ECOs. Parameter changes allow reuse only before the first affected stage. Evidence review, authorization, locks, budgets and independent re-verification still apply.
- `orfs_review.py` and `orfs_control.py` handle ORFS metrics, congestion probes and built-in repair rules. Registered tools use `adapter_review.py` and `registered_control.py`.

### Declaring parameters for Agent Core and the optimization panel

Declare adjustable numeric parameters on the production adapter. Use a unique name within the flow and a type of `integer` or `number`. A routing adapter could declare the following field.

```json
{"repairParameters":{"EFFORT":{"type":"integer","min":1,"max":3}}}
```

The script must read `parameters.EFFORT` from the request and pass it to the tool. Task confirmation freezes the range and stage binding. A routing change can reuse a validated CTS or earlier checkpoint. A synthesis change requires a full run. Explicit selection of an invalid checkpoint fails. Profiles without declared parameters and `testOnly` profiles cannot run autonomous experiments. Continuing after acceptance requires a confirmed optimization objective and remaining budget. Each branch still requires stage reviews and independent verification.

The independent verifier may include `areaUm2`, `wirelengthUm` and `power`. Use the full `power-estimate.json` record format with watts, all frozen corners and the worst total. Each corner's `path` is relative to the verification receipt directory and its `sha256` must match the report. Power comparisons require matching periods, methods, activity assumptions and coverage. Gate-level VCD also requires matching workload hashes and sampling windows. Stage estimates cannot replace missing independent evidence for promotion.

## Script protocol and independent verification

The run contract uses stage schema 2 and the registry uses schema 1. The default `request` driver uses an isolated step directory and appends the absolute JSON request path to the command. The request carries stage and adapter identity, technology, the frozen input manifest, input identities, the output contract, and the output directory. Write nonempty artifacts inside the output directory and report their relative paths and measured metrics in `result.json`. Report the corner and coverage of timing values.

`inputs` provides `absolutePath`, `format`, `stage`, and `sha256` by role. The runner validates formats, hashes, and the frozen input manifest when downstream stages consume files. Keep the wrapper running until the EDA process exits so the runner can handle exit status, timeout, and cancellation.

```json
{"artifacts":{"parasitics":"design.spef"},"metrics":[{"key":"setup_ns","value":0.23,"unit":"ns","corner":"typical","coverage":"post-route","report":"timing.rpt"}]}
```

The verifier independently checks final artifacts and binds its results to `artifactHashes` and `inputManifestSha256`. Provide `areaUm2` or `dieAreaUm` for frozen area or die bounds. The interface fixture is marked `testOnly` and returns `TEST_ONLY`. Use production analysis tools for design acceptance.

In `verifiedDesign`, identify the checked design with `top`, `clock`, `periodNs`, `sdc`, and, when required, `ports`. Map `PNR_SDC_FILE` and `SIGNOFF_SDC_FILE` to their SHA-256 values in `sdc`, and map port names to `[direction,width]` in `ports`. In `checks`, report setup and hold `slackNs` for every frozen corner, and integer `violations` for electrical, antenna, DRC, and LVS checks. Include `passed`, a relative `report` path, and its `sha256` for each check. Passing requires nonnegative slack and zero violations.

Use `eda_recover` within the same frozen flow. Changing the tool combination requires confirmation. Use `eda_begin.reuse_from` to reference a stopped run in the same conversation. The runner determines the reusable boundary from input identities, technology, upstream adapters, and checkpoint receipts. Downstream stages and independent acceptance run again.

## Tool scripts, reports and layout views

Administrators can set `binding` on individual adapters. Each option is independent. Omitting the binding preserves the existing script protocol. Built-in ORFS profiles need no changes. The following example replaces `adapters.synthesis` in the sample registry. Supply the actual tool command, version, corner and `synth.tcl` beside the registry.

```json
{
  "version": "vendor-1.0",
  "script": "synth.tcl",
  "preflight": ["vendor-shell", "-version"],
  "command": ["vendor-shell", "-file", "{script}"],
  "inputs": {},
  "outputs": {"netlist": "verilog", "constraints": "sdc"},
  "binding": {
    "driver": "tcl",
    "artifacts": {"netlist": "mapped.v", "constraints": "mapped.sdc"},
    "reports": [
      {"file": "timing.rpt", "format": "text", "metrics": [
        {"field": "WNS (ps)", "key": "setup_ns", "corner": "typical", "unit": "ns", "scale": 0.001}
      ]},
      {"file": "qor.json", "format": "json", "metrics": [
        {"field": ["summary", "power_mW"], "key": "power_w", "unit": "W", "scale": 0.001}
      ]}
    ]
  }
}
```

```tcl
set r $::chipgo::request
set inputDir [dict get $r inputDir]
set tech [dict get $r technology]
set params [dict get $r parameters]
set netlist [dict get $r outputFiles netlist]
set sdc [dict get $r outputFiles constraints]
lassign [dict get $r reportFiles] timingReport powerReport
```

- The `tcl` driver replaces the standalone `{script}` argument and appends no request argument. The shell must support Tcl 8.5 dictionaries and UTF-8 scripts. `::chipgo::requestFile` holds the absolute request path. Use vendor commands to read inputs and write the files above. Downstream scripts can read a declared design input via `dict get $r inputs design absolutePath`. Treat parameter values as data and avoid `eval`. Version, license and route probes keep their existing protocols.
- `artifacts` maps every output role to a relative file in the step directory. Create any subdirectories in the script. With this mapping the runner can generate `result.json`. Otherwise the script or converter must supply it. Avoid reserved names such as `request.json`, `result.json` and `execution.json`. The request includes `outputFiles`, ordered `reportFiles` and `layoutFile` only for declared outputs, reports and views.
- `text` matches an exact, unique label followed by a number, such as `WNS (ps) : -120` or `WNS (ps) = -120`. `json` follows object keys to a number in files up to 32 MiB. Values are multiplied by `scale` (default 1) and recorded in `unit`. Missing fields, duplicate text labels and invalid values fail the stage. Use `setup_ns`, `hold_ns`, `setup_tns_ns` and `hold_tns_ns` with a registered corner. Endpoint counts use `setup_endpoints` and `hold_endpoints` in `count`. Area uses `area_um2` in `um2` and power uses `power_w` in `W`.
- To handle complex tables or private databases, add `"postprocess":{"script":"convert.py","command":["{python}","{script}"]}` inside `binding`. After tool success the execution host runs this converter within the remaining timeout and appends the request path. Converter failure fails the stage. Both scripts contribute to the frozen flow digest. Confirm the updated flow and recheck checkpoint compatibility after changes.
- Add `{"file":"paths.json","format":"timing-paths-v1"}` or `{"file":"markers.json","format":"markers-v1"}` to `reports`. Each file contains a JSON array up to 1 MiB. Example entries are `{"startpoint":"A","endpoint":"B","slackNs":-0.12,"nets":["n"],"instances":["u"]}` and `{"rule":"spacing","xUm":1.2,"yUm":3.4,"layer":"M1"}`. Marker coordinates use micrometers. An empty array clears previous observations of that kind.
- For physical stages add `"layout":{"format":"chipgo-v1","file":"view.json"}` inside `binding`. Export up to 32 MiB of JSON as shown below. Coordinates use database units, with `units` per micrometer. `core` defaults to `die`. Instances have a name and a rectangle. Net rectangles are grouped by zero-based layer index with four coordinates per rectangle. Include instances or nets and set `placementTruncated:true` for sampled placement. SSH can return the derived view while keeping the private database on the execution host. Missing or invalid views produce a warning. The independent verifier still requires full evidence.

```json
{"version":1,"units":1000,"die":[0,0,10000,8000],"layers":["M1"],"instances":[["u",100,200,300,400]],"nets":[["n",[[0,[100,200,500,220]]]]]}
```

## Macro views

Supply arrays of config-relative paths for `ADDITIONAL_LEFS`, `ADDITIONAL_LIBS`, `ADDITIONAL_GDS`, and `ADDITIONAL_CDL`. When supplying GDS views, include a matching GDS cell for each LEF cell used by the design. Use unique subcircuit names across the LVS reference libraries. Macro views freeze with the inputs and changes require readmission.

For physical signoff with native `orfs.json`, pass its path in `design.config`. Retries retain the existing testbench or frozen workload. For gate activity power, provide `preflight.workload` in `project_prepare` and set `definition.execution.require_power_workload=true` in `task_propose`. Vectorless estimates cannot establish a workload power improvement.

### Tuning a physical implementation

Starting from project defaults sets the first attempt. After a failure, use `eda_repair_policy` to review the evidence, remaining budget, explicit locks and compatible checkpoints. After two consecutive failures of the same class, `strategy_change` identifies both attempts and suggests a different approach. Keep the RTL, timing constraints, fixed die and core boundaries, macro views and I/O windows unchanged.

* After PDN generation, inspect supply names, macro orientations and rail access for `PSM-0043` or `PSM-0069`. For Nangate45, ChipGO checks the macro pin geometry before selecting a direct metal4 to metal7 supply connection. A project `PDN_TCL` takes precedence. Repeated shorts call for a placement review before another grid edit.
* `RTLMP_MIN_CHANNEL_SIZE` takes one width or an X/Y pair in micrometres for automatic macro placement. `MACRO_ROWS_HALO_X` and `MACRO_ROWS_HALO_Y` control row clearance. Use `ABC_AREA` for area-oriented mapping, `GPL_PLACE_IOS` for concurrent I/O placement and `MAX_ROUTING_LAYER` for the platform routing ceiling.
* Isolation runs after clock tree synthesis and preserves all sinks. Use `CAP_MARGIN` and `SLEW_MARGIN` from 0 to 60 percent for repair headroom. The acceptance limits stay fixed. Apply `ELECTRICAL_UPSIZE` to the measured CTS checkpoint. Remeasure after rebuilding the netlist or the tree.
* Admission rejects unsupported literal Tcl commands and conflicting PDN options. Dynamic Tcl still needs runtime validation.

### Native LVS and antenna repair

| Platform | LVS in independent acceptance | Antenna repair |
| --- | --- | --- |
| Nangate45 | No native deck. ChipGO records `lvs_mode=skipped_non_native` and `lvs_pass=null`. All required checks must still pass for `PASS`. | `buffer_isolation` |
| SKY130HD and GF180 | A match is mandatory. If KLayout DRC finds violations, the attempt fails immediately with `lvs_mode=skipped_drc_failed`. A clean rerun must pass LVS. | `diode` |

The platform controls the acceptance scope. `LVS_MODE` in `orfs.json` cannot override it. Existing `auto`, `full` and `macro_blackbox` configurations retain their input checks. Historical black-box receipts cover macro boundary wiring and exclude internal transistors. The local FreePDK45 comparison deck is available for standalone research.

On Nangate45, inspect `antenna_sources` and `measured_repairs` in `verdict.json`. Match `ports` to `ANTENNA_BUFFER_PORTS`, `macro_outputs` to `ANTENNA_BUFFER_MACRO_OUTPUTS` and `macro_tie_inputs` to `ANTENNA_BUFFER_MACRO_TIES`. The last class requires a single constant driver feeding only verified macro inputs. Prefer `["*"]` for each affected class on the first retry. A narrower list takes port names or macro paths in `instance/path/pin` form. Recheck placement, timing, electrical limits and KLayout DRC.

In a source environment, use the command below to compare a flattened SRAM layout with its reference and inspect `lvs.json`. Omit `--normalize` for already flat inputs. Qualify the full project through the complete acceptance flow.

Set `MACRO`, `GDS`, `CDL` and `OUTPUT_DIR` to the macro name, layout path, reference netlist path and a new output directory. Run from the repository root.

```bash
python3 engine/chipgo_engine/lvs/qualify_sram.py "$MACRO" "$GDS" "$CDL" "$OUTPUT_DIR" --normalize
```

<a id="diagnostics"></a>

## Script adapter admission, diagnostics, and recovery

Before creating a script-flow run, the source Host checks the execution environment. Under the same execution account, concurrent checks for the same frozen configuration share a single probe. Successful results are reusable for 120 seconds and failures back off for 30 seconds. The failure receipt's `retryAfterEpoch` uses Unix seconds. Changes to technology files or registered server scripts invalidate the cache. Set `CHIPGO_PROBE_CACHE` on the execution host to choose the account's cache directory.

### Site adapters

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

### Read the evidence

The `eda_evidence` stage receipt records the first registered tool error, report line, source location, and hash. Read the same log in pages with `eda_read(evidence_id, offset, limit)`. The wrapper and underlying tool have separate exit codes. For routing diagnosis, use DEF geometry, the detailed-routing log, and connectivity reports from the same candidate. `checkCoverage` records the antenna-count coverage supported by the signoff evidence. A passing verdict requires reports that are present, nonempty, and match their recorded identities.
