# Conversation evidence and recovery

The conversation lifecycle and EDA acceptance are separate. A completed model turn
does not imply that a physical flow completed or passed verification.

## External flows

Use ORFS for new ChipGO implementation runs. To read an existing report directory inside the conversation project, call `eda_register_external(evidence_dir="rtl2gds")`. For an existing unbound engine run, use `eda_register_external(engine_tag="tag")`.
Registration is idempotent, preserves the active ORFS binding, and rejects an
engine tag already owned by another conversation. Do not move run directories or
edit session pointers to bypass flow guards.

The workbench refreshes registered evidence without another model turn. Project
exports can expose `04_verify/verdict.json` (or root `verdict.json`) with `overall`
and `criteria` entries (`criterion`, `status`, `detail`). Reports, logs and JSON
are indexed with bounded traversal. ORFS `metrics.json` metrics are displayed
as external estimates. Missing numbers stay unknown. `conditional` or any `open`
criterion is shown as an unclosed condition. Even an external report saying
`pass` is not promoted to acceptance against this conversation's frozen contract.
For registered engine runs, a clock-period mismatch with the frozen task is
explicitly flagged even if the external verifier passed its own configuration.

Canonical verdicts are read independently of the 120-entry display
limit (`04_verify/verdict.json`, then root `verdict.json`, then
`deliverables/verdict.json`). Criterion `evidence` arrays may name files relative
to the registered directory or its project. Resolved paths must remain inside
the registered directory. Prefer explicit references to final `metrics.json`
and `6_final.gds`. Metrics follow these references. Without references, only a
single unambiguous non-archived metric report is eligible. Missing references
never fall back to archived attempts. Original reports remain available.

Optional `clock_ns`, `corners`, `flow`, `open_items` and `waived` fields describe
the external report's scope. Criteria are shown individually, including waiver
details and evidence paths. An internally consistent `overall: pass` is labeled
as an **external report pass**, with its waiver count. `verdictPassed` remains
null. External criteria replace the fixed nine-corner gate labels, and external
clock values are not presented as a host-frozen task contract. The PPA cards
identify their source report. The original timing criterion shows the worst
values across corners.

Register existing evidence explicitly when you need it in a new conversation.

## Timeout and cancellation

`eda_configure(timeout=7200)` saves a per-conversation timeout for subsequent
`eda_begin` calls. `eda_begin(..., timeout=7200, recovery_reason="...")` also
accepts an explicit override. Valid values are integer seconds from 30 to 86400.
The application does not need to restart. An already running action is unaffected.

For a failed action, inspect its evidence and record `eda_review(phase="failure")`.
After a reviewed timeout, use `eda_restart` with the design, reason, and an
appropriate timeout in seconds. Follow the confirmed SDC policy and investigate
resources and stage progress before retrying. [Acceptance policy](REPAIR_POLICY.md)

A cancelled/interrupted/closed run with no recorded failure can be replaced with
a recovery reason. A verified pass remains protected. Prior evidence and frozen
requirements are retained. The replacement creates a fresh input snapshot.
Consult the acceptance policy before reusing a sealed checkpoint.

Execution timeout/failure overrides idle/closed worker lifecycle in the workbench.
The failed stage comes from the engine's next-stage index and its execution report. The tool's own exit code determines execution success.

## Conversation exports

DSH appends independently compressed Zstandard frames. The trajectory reader
decodes every frame with a total decompressed-size limit and rejects a corrupted
tail instead of silently returning only the session header.
