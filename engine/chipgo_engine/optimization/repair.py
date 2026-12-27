"""Rank legal physical repairs using measured stage failures and signoff results."""

import re

from tool_runtime import read


def _stage_repair(e, failure, locks):
    key = "CTS_REPAIR_MAX_BUFFER_PERCENT"
    if "CTS_DEFER_HOLD_REPAIR" not in locks and not e.config.get(
        "CTS_DEFER_HOLD_REPAIR"
    ):
        observed = failure.get("diagnosis") or {}
        bulk = observed.get("cts_hold_buffers", 0)
        if (
            failure["category"]
            in (
                "cts_hold_buffer_budget",
                "cts_legalization",
                "global_route_timeout",
                "global_route_congestion",
            )
            and bulk >= 10000
        ):
            changes = {"CTS_DEFER_HOLD_REPAIR": 1}
            if (
                failure["category"].startswith("global_route")
                and "ROUTING_LAYER_ADJUSTMENT" not in locks
            ):
                changes["ROUTING_LAYER_ADJUSTMENT"] = 0.25
            if key not in locks and e.config.get(key, 20) < 80:
                changes[key] = 80
            if not any(
                read(file) == {**e.config, **changes}
                for file in e.job.glob("attempt-*/input/config.json")
            ):
                return dict(
                    changes=changes,
                    evidence_refs=[failure["report"]],
                    reason="Large pre-route hold buffer insertion left residual hold or congested routing. Repair setup at CTS, then repair hold using global-route parasitics. Keep the SDC and require the same independent hold and DRC checks.",
                )
    if (
        failure["category"] in ("global_route_timeout", "global_route_congestion")
        and "ROUTING_LAYER_ADJUSTMENT" not in locks
    ):
        hints = e.work / "input/project-physical-hints.json"
        source_patch = read(hints)["changes"] if hints.is_file() else {}
        probe_improved = any(
            pair.get("measurements")
            and pair["measurements"]["after"] < pair["measurements"]["before"]
            for file in e.work.glob("route-probes/*/receipt.json")
            for pair in read(file).get("comparisons", [])
        )
        if (
            (
                "ROUTING_LAYER_ADJUSTMENT" in e.config
                or not probe_improved
                and len(list(e.work.glob("route-probes/*/receipt.json"))) >= 2
            )
            and source_patch
            and not source_patch.keys() & locks.keys()
        ):
            if not any(
                read(file) == {**e.config, **source_patch}
                for file in e.job.glob("attempt-*/input/config.json")
            ):
                return dict(
                    changes=source_patch,
                    evidence_refs=[
                        failure["report"],
                        hints.relative_to(e.job).as_posix(),
                    ],
                    reason="Use the confirmed project floorplan and placement hints after the capacity-only evidence failed to resolve the global-route congestion.",
                )
        for adjustment in (0.25, 0.15):
            if adjustment >= e.config.get("ROUTING_LAYER_ADJUSTMENT", 0.5):
                continue
            changes = {"ROUTING_LAYER_ADJUSTMENT": adjustment}
            if not any(
                read(file) == {**e.config, **changes}
                for file in e.job.glob("attempt-*/input/config.json")
            ):
                return dict(
                    changes=changes,
                    evidence_refs=[failure["report"]],
                    reason="Global routing exhausted its budget in congestion iterations. Relax the global router capacity derating within the validated range and require detailed routing and independent DRC.",
                )
    if failure["category"] == "cts_hold_buffer_budget" and key not in locks:
        limit = next(
            (value for value in (50, 80) if value > e.config.get(key, 20)), None
        )
        if limit is not None:
            return dict(
                changes={key: limit},
                reason=f"CTS hold repair hit its buffer budget (RSZ-0060); increase the CTS search cap to {limit}% with the frozen SDC and independent acceptance unchanged.",
                evidence_refs=[failure["report"]],
            )
    return None


def _measured_repairs(e, verdict, locks):
    key = "HOLD_SLACK_MARGIN"
    measured = {
        k: v
        for k, v in (verdict.get("measured_repairs") or {}).items()
        if k not in locks
        and v != e.config.get(k)
        and not (
            k == "ANTENNA_BUFFER_PORTS"
            and {"DIE_AREA", "CORE_AREA"}.intersection(locks)
        )
    }
    if "ANTENNA_BUFFER_PORTS" in measured:
        ports = sorted(
            set(
                e.config.get("ANTENNA_BUFFER_PORTS", [])
                + measured["ANTENNA_BUFFER_PORTS"]
            )
        )
        if len(ports) <= 16:
            measured["ANTENNA_BUFFER_PORTS"] = ports
        else:
            measured.pop("ANTENNA_BUFFER_PORTS")
    if "ELECTRICAL_UPSIZE" in measured:
        previous = {
            row["instance"]: row for row in e.config.get("ELECTRICAL_UPSIZE", [])
        }
        for row in measured["ELECTRICAL_UPSIZE"]:
            previous[row["instance"]] = row
        if len(previous) <= 16:
            measured["ELECTRICAL_UPSIZE"] = [
                previous[name] for name in sorted(previous)
            ]
        else:
            measured.pop("ELECTRICAL_UPSIZE")
    metrics = verdict.get("metrics") or {}
    setup, hold = metrics.get("timing__setup__ws"), metrics.get("timing__hold__ws")
    if (
        key not in locks
        and verdict.get("timing_pass") is False
        and isinstance(setup, (float, int))
        and setup >= 0
        and isinstance(hold, (float, int))
        and -0.1 <= hold < 0
    ):
        margin = next(
            (
                value
                for value in (0.02, 0.05, 0.10, 0.20)
                if value > e.config.get(key, 0) and value >= -hold + 0.005
            ),
            None,
        )
        if margin is not None:
            measured[key] = margin
    return measured


def automatic_repair(bridge, failure):
    e = bridge.engine
    if not getattr(e, "physical_only", False):
        return None
    if failure and failure["category"] in (
        "power_workload_preflight",
        "power_analysis_failed",
    ):
        return None
    if e.max_attempts is not None and e.attempt >= e.max_attempts:
        return None
    contract = e.work / "input/task-requirements.json"
    task = read(contract) if contract.is_file() else {}
    locks = task.get("executionPolicy", {}).get("physical_locks", {})
    if failure:
        candidate = _stage_repair(e, failure, locks)
        if candidate:
            return candidate
    key = "HOLD_SLACK_MARGIN"
    verdict = bridge.verdict or {}

    def new_candidate(changes, reason):
        if not changes or all(e.config.get(k) == v for k, v in changes.items()):
            return None
        if any(
            read(file) == {**e.config, **changes}
            for file in e.job.glob("attempt-*/input/config.json")
        ):
            return None
        return dict(
            changes=changes,
            reason=reason,
            evidence_refs=[
                failure["report"]
                if failure
                else (e.work / "verdict.json").relative_to(e.job).as_posix()
            ],
        )

    if failure:
        if (
            failure.get("stage") == "route"
            and "ANTENNA_BUFFER_PORTS" in e.config
            and "ANTENNA_BUFFER_PORTS" not in locks
        ):
            ports = e.config["ANTENNA_BUFFER_PORTS"]
            if len(ports) > 1:
                return new_candidate(
                    {"ANTENNA_BUFFER_PORTS": ports[:1]},
                    "The combined port repair failed during routing. Test its first affected port separately.",
                )
        return None
    measured = _measured_repairs(e, verdict, locks)
    if measured:
        candidate = new_candidate(
            measured,
            "Apply measured backend repairs for the current antenna, electrical or timing findings and rerun independent checks.",
        )
        if candidate:
            return candidate
    layout = verdict.get("layout_verification") or {}
    categories = layout.get("categories") or {}
    # KLayout measures GDS geometry independently of the router's antenna
    # checks. Try one compact floorplan to shorten exposed metal. Re-run
    # the entire physical flow, including extracted timing and both decks.
    geometry = {
        "DIE_AREA",
        "CORE_AREA",
        "CORE_UTILIZATION",
        "CORE_MARGIN",
        "PLACE_DENSITY",
        "IO_PIN_MIN_DISTANCE_TRACKS",
    }
    requirements = task.get("requirements", {})
    physical = requirements.get("definition", requirements).get("physical") or {}
    if (
        "route_or_klayout_drc" in verdict.get("failed_physical", [])
        and (verdict.get("metrics") or {}).get("route__drc_errors") == 0
        and categories
        and all(
            re.fullmatch(r"METAL[1-9]\d*_ANTENNA", rule)
            and type(count) is int
            and count > 0
            for rule, count in categories.items()
        )
        and sum(categories.values()) == layout.get("violations")
        and not geometry.intersection(locks)
        and not physical.get("die_area_um")
        and not {"DIE_AREA", "CORE_AREA"}.intersection(e.config)
        and e.config.get("CORE_UTILIZATION", 35) < 80
    ):
        changes = dict(
            CORE_UTILIZATION=80,
            CORE_MARGIN=2,
            PLACE_DENSITY=0.85,
            IO_PIN_MIN_DISTANCE_TRACKS=1,
        )
        if key not in locks and e.config.get(key, 0) < 0.02:
            changes[key] = 0.02
        candidate = new_candidate(
            changes,
            f"KLayout found {layout['violations']} antenna violations. Test a compact floorplan and independently verify the candidate.",
        )
        if candidate:
            return candidate
    if (verdict.get("electrical_checks") or {}).get("max_cap", {}).get(
        "status"
    ) == "violations" and "CAP_MARGIN" not in locks:
        for margin in (8, 15):
            if margin > e.config.get("CAP_MARGIN", 0):
                candidate = new_candidate(
                    {"CAP_MARGIN": margin},
                    "Increase the implementation capacitance repair margin and measure the final extracted load.",
                )
                if candidate:
                    return {**candidate, "basis": "exploratory_parameter"}
    return None
