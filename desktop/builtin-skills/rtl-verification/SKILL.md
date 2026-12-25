---
name: rtl-verification
description: Build self-checking RTL regressions for reset, signed arithmetic, latency, handshakes and backpressure.
---

# RTL verification

1. Derive expected behavior from the specification before reading RTL. Use `task_memory` and `project_read` for active edges, reset polarity and synchrony, valid cycles, overflow and truncation. Resolve ambiguity with `ask_user_question`. Avoid copying the implementation into the reference model.
2. Exercise zero, signed extremes, carry and overflow. Test consecutive transfers, random backpressure, extended stalls, full/empty transitions and reset interruption. Count transfers only on valid and ready. Check stable payload under stalls and use a scoreboard to detect reordering, wrong values, drops, duplicates and incomplete draining.
3. Write tests and models using `project_write` and `project_edit`. Run with `project_run` and retain seeds and failing inputs. Bound runtime, exit nonzero on failure and emit PASS only after all checks. Reproduce defects before confirming fixes. Restore temporary fault injections and retain observations. Keep frozen tests and expected values intact.
4. Record properties, assumptions, bounds and unproven cases for available formal checks. Distinguish simulation, independent reference models and formal proof. Rerunning a self-test in another process gives no independent oracle.
5. Before freezing, record tested and untested ranges in `design.coverage.covered` and `design.coverage.unverified`. Include shifts, saturation, reset interruptions, protocol errors and exact latency. Small sample sets and assertion counts cannot establish full coverage. Report gaps in frozen tasks. Confirm new requirements with the user.
6. Use `eda_functional` and independent `eda_verify` for combined acceptance. Mark omitted functional checks explicitly for physical-only runs. Deliver a specification-to-test mapping, results, gaps, waveforms and logs. Record evidence with `task_note`.
