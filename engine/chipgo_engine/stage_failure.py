"""Read the latest failed stage from its persisted execution receipts."""

from tool_runtime import read
from flow_contract import stages


def stage_failure(e):
    if not e.failed:
        return None
    if getattr(e, "adapter", None):
        return execution_failure(e)
    for stage, file in (
        ("power", "power-failure.json"),
        ("synthesis", "power-preflight.json"),
    ):
        report = e.work / file
        if report.is_file():
            result = read(report)
            if result.get("passed") is False:
                return dict(
                    stage=stage,
                    category=result["failure_category"],
                    error=result["error"],
                    report=report.relative_to(e.job).as_posix(),
                    instruction="Review the workload diagnostic, fix the TB/manifest or simulation inputs in the working copy, then eda_restart(design, reason).",
                )
    for stage, name in (
        ("synthesis", "synthesis-admission.json"),
        ("functional", "rtl-functional/verdict.json"),
    ):
        report = e.work / name
        if not report.is_file():
            continue
        result = read(report)
        if result.get("passed") is not False:
            continue
        if result.get("failure_category") in (
            "design_interface_changed",
            "interface_evidence_missing",
        ):
            return dict(
                stage="synthesis",
                category=result["failure_category"],
                error=result["error"],
                report=(e.work / "design-boundary.json").relative_to(e.job).as_posix(),
            )
        if stage == "synthesis" and getattr(e, "physical_only", False):
            return dict(
                stage=stage,
                category="physical_input_invalid",
                error=result["error"],
                report=report.relative_to(e.job).as_posix(),
            )
        if stage == "synthesis" and result.get("status"):
            return dict(
                stage=stage,
                category="netlist_" + result["status"],
                error=result.get("error")
                or result.get("fallback_reason")
                or result["status"],
                report=report.relative_to(e.job).as_posix(),
                instruction="Read the proof and regression receipts. Keep the frozen contract. An identical retry cannot resolve a proof timeout.",
            )
        tail = result.get("failure_tail", "")
        assertion = next(
            (
                line
                for line in tail.splitlines()
                if line.lstrip().startswith(("FATAL:", "ERROR:", "%Error"))
            ),
            None,
        )
        return dict(
            stage=stage,
            category="mapped_gate_regression"
            if stage == "synthesis"
            else "rtl_regression",
            error=assertion or result.get("error") or "Functional regression failed",
            tail=tail[-3000:],
            expected_checks=result.get("expected_checks"),
            observed_checks=result.get("observed_checks"),
            report=report.relative_to(e.job).as_posix(),
            instruction="Diagnose the failure with the frozen oracle. Compare elaborated RTL and mapped netlist for a mapped gate failure. Diagnose test/data/frontend compatibility first. Fix RTL only when the confirmed task permits RTL edits, then use eda_restart(design, reason) to re-admit the repaired inputs.",
        )
    return execution_failure(e)


def execution_failure(e):
    for stage in reversed(
        stages(e)
        if getattr(e, "physical_only", False)
        else ("synthesis", "route", "signoff")
    ):
        report = e.work / f"{stage}-execution.json"
        if report.is_file():
            result = read(report)
            if result.get("returncode") not in (None, 0):
                return dict(
                    stage=stage,
                    category=result.get("failure_category", "tool_failure"),
                    diagnosis=result.get("diagnostic")
                    or result.get("failure_diagnosis"),
                    budget=result.get("budget"),
                    timing_recovery=result.get("timing_recovery"),
                    error=result.get("error")
                    or result.get("reason")
                    or f"{stage} exited with code {result['returncode']}",
                    report=report.relative_to(e.job).as_posix(),
                    tail=result.get("failure_tail", "")[-3000:],
                )
    return None
