"""Evaluate simulator results against lightweight and frozen acceptance contracts."""

import re

from verification.simulation_protocol import PROTOCOL, parse_simulation_checks
from verification.coverage_results import parse_coverage_bins


def simulation_summary(text, returncode, marker, contract, *, lightweight=False):
    checks = parse_simulation_checks(text)
    warnings = []
    error = re.search(
        r"(?im)^\s*(?:ERROR:|FATAL:|%Error:|%Fatal:|ASSERT(?:ION)?_FAIL(?:_[A-Za-z0-9_]+)?(?:\s|:|$))|\$readmem[hb].*Unable to open|\bFUNCTIONAL_FAIL\b",
        text,
    )
    failed_counts = any(
        e in ("failed_checks", "partial_checks") for e in checks["errors"]
    )
    passed = (
        returncode == 0
        and marker in text
        and not error
        and not failed_counts
        and checks["count"] != 0
    )
    try:
        coverage = parse_coverage_bins(contract or {}, text)
    except ValueError as exc:
        coverage = dict(
            passed=False,
            hits={},
            missing=list((contract or {}).get("coverage_bins") or {}),
            error=str(exc),
        )
    expected = (contract or {}).get("expected_checks")
    if checks["errors"]:
        warnings.extend(checks["errors"])
    if expected is not None and checks["count"] != expected:
        warnings.append("declared_check_count_not_matched")
    if not coverage["passed"]:
        warnings.append("coverage_summary_incomplete")
    if not lightweight and warnings:
        passed = False
    return dict(
        passed=bool(passed),
        observed_checks=checks["count"],
        check_evidence=checks,
        coverage_evidence=coverage,
        diagnostics=warnings,
        simulation_error=bool(error or failed_counts),
        simulation_returncode=returncode,
    )


def apply_simulation_result(verdict, result, contract, lightweight):
    marker = contract["pass_marker"]
    if lightweight:
        summary = simulation_summary(
            result.stdout, result.returncode, marker, contract, lightweight=True
        )
        verdict.update(summary)
        verdict["verification_mode"] = "spec-testbench-simulation"
        verdict["evidence_protocol"] = PROTOCOL
        if not verdict["passed"]:
            verdict["error"] = (
                "Functional simulation failed: inspect simulation.log for assertion errors, missing completion, zero executed checks or tool failure"
            )
    else:
        verdict["passed"] = result.returncode == 0 and marker in result.stdout
        verdict["evidence_protocol"] = PROTOCOL
        verdict["check_evidence"] = parse_simulation_checks(result.stdout)
        verdict["observed_checks"] = verdict["check_evidence"]["count"]
        simulation_error = re.search(
            r"(?im)^\s*(?:ERROR:|FATAL:)|\$readmem[hb].*Unable to open|\bFUNCTIONAL_FAIL\b",
            result.stdout,
        )
        if (
            simulation_error
            or verdict["observed_checks"] == 0
            or verdict["check_evidence"]["errors"]
        ):
            verdict["passed"] = False
            verdict["contract_mismatch"] = (
                "simulation_error" if simulation_error else "zero_checks"
            )
            verdict["error"] = (
                "Simulation reported an error or executed zero checks; a pass marker alone is insufficient"
            )
        if (
            result.returncode == 0
            and not simulation_error
            and not verdict["check_evidence"]["errors"]
            and verdict["expected_checks"] is not None
            and verdict["observed_checks"] is None
        ):
            verdict["passed"] = False
            verdict["contract_mismatch"] = "test_count_missing"
            verdict["error"] = "Check count missing, unrecognized or conflicting"
        elif (
            result.returncode == 0
            and verdict["expected_checks"] is not None
            and verdict["observed_checks"] is not None
            and verdict["expected_checks"] != verdict["observed_checks"]
        ):
            verdict["passed"] = False
            verdict["contract_mismatch"] = "test_count"
            verdict["error"] = (
                f"test contract expects {verdict['expected_checks']} checks, "
                f"but the frozen testbench emitted {verdict['observed_checks']}"
            )
        verdict["simulation_returncode"] = result.returncode
        verdict["coverage_evidence"] = parse_coverage_bins(
            contract or {}, result.stdout
        )
        if result.returncode == 0 and verdict["coverage_evidence"]["missing"]:
            verdict["passed"] = False
            verdict["contract_mismatch"] = "required_coverage_missing"
            verdict["error"] = (
                "Required coverage bins not hit: "
                + ",".join(verdict["coverage_evidence"]["missing"])
                + "; emit COVERAGE_HIT <bin_name> count=<actual_hits> once per bin"
            )
