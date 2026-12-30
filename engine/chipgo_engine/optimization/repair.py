"""Rank legal physical repairs using measured stage failures and signoff results."""

import re
import xml.etree.ElementTree as ET

from common import TECHNOLOGY
from optimization.strategy import strategy_change
from orfs_flow import ANTENNA_HOOKS, DEFAULT_DENSITY, verified_inputs
from physical_repair import internal_drc_cells, valid_repair
from repair_policy import ALIASES, canonical_parameters
from tool_runtime import read


def library_readmission(e, verdict):
    """Propose a reviewed re-map, never a mutable implementation patch."""
    if (
        not getattr(e, "physical_only", False)
        or not verdict
        or verdict.get("passed") is not False
        or not verdict.get("rtl2gds_complete")
        or "route_or_klayout_drc" not in verdict.get("failed_physical", [])
        or (e.max_attempts is not None and e.attempt >= e.max_attempts)
    ):
        return None
    key = "ADDITIONAL_DONT_USE_CELLS"
    try:
        cells = internal_drc_cells(e.work, verdict, e.config)
        if not cells:
            return None
        inputs = e.work / "input"
        verified_inputs(e.work)
        if read(inputs / "config.json") != e.config:
            return None
        task = read(inputs / "task-requirements.json")
        locks = task.get("executionPolicy", {}).get("physical_locks", {})
        if key in locks or read(inputs / "implementation-intent.json").get("source") != "selected-config":
            return None
        exclusions = [*e.config.get(key, []), *(row["cell"] for row in cells)]
        if len(exclusions) > 16:
            return None
        patch = {key: exclusions}
        for key in ANTENNA_HOOKS:
            previous = e.config.get(key, [])
            affected = (verdict.get("measured_repairs") or {}).get(key, [])
            if key not in locks and (previous or affected):
                combined = _sources(previous, affected)
                if valid_repair(key, combined):
                    patch[key] = combined
        result = dict(
            authority="suggestion-only; model review required",
            cells=cells,
            config_merge=patch,
            evidence_refs=[
                f"{e.work.name}/verdict.json",
                f"{e.work.name}/{verdict['layout_verification']['report']}",
            ],
            reason="KLayout markers match internal edges of placed standard cells. Re-synthesize without those masters and rerun independent timing, DRC and applicable native LVS.",
            instruction="Review this before a port-only retry. Read the original design.config in the authorized work copy. Merge these lists with existing values, preserving all user constraints and platform defaults. Never edit frozen inputs. After failure review and checking the edit, use eda_restart(design, reason) with the same config path, no changes or checkpoint.",
        )
        if e.config.get("ELECTRICAL_UPSIZE"):
            if "ELECTRICAL_UPSIZE" in locks:
                return None
            result["remove_before_remap"] = ["ELECTRICAL_UPSIZE"]
            result["instruction"] += " Remove the old instance-specific sizing from the work copy before remapping. Remeasure drivers after routing."
        return result
    except (OSError, KeyError, TypeError, ValueError, IndexError, ET.ParseError):
        # Missing or inconsistent evidence must not block ordinary repair options.
        return None


def _stage_repair(e, failure, locks, pivot):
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
            and (bulk >= 10000 or (pivot and pivot["category"] == "cts_hold_buffer_budget"))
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
                pivot or "ROUTING_LAYER_ADJUSTMENT" in e.config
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
        if pivot:
            # The router has already failed twice. Avoid a third capacity-only retry.
            return None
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
    if not pivot and failure["category"] == "cts_hold_buffer_budget" and key not in locks:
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


def _sources(previous, affected):
    # Exact pins remain evidence in the verdict. A new route can expose
    # different pins of the same class, so cover that class on the first retry.
    return ["*"] if affected else previous


def _closer_isolation(config, locks, changes):
    key = "ANTENNA_BUFFER_INSET_UM"
    if key not in locks:
        for inset in (1, 0):
            if inset < config.get(key, 1):
                changes[key] = inset
                break


def _measured_repairs(e, verdict, locks):
    key = "HOLD_SLACK_MARGIN"
    measured = {}
    for name, requested in (verdict.get("measured_repairs") or {}).items():
        if name in locks:
            continue
        existing = e.config.get(name, [])
        if name in ANTENNA_HOOKS:
            if "BUF_X4" in e.config.get("ADDITIONAL_DONT_USE_CELLS", []):
                continue
            requested = _sources(existing, requested)
            if set(requested) == set(existing):
                if existing == ["*"] and name != "ANTENNA_BUFFER_MACRO_TIES" and verdict.get("antenna_sources"):
                    _closer_isolation(e.config, locks, measured)
                continue
        elif name == "DRC_CELL_REPLACEMENTS":
            if "ADDITIONAL_DONT_USE_CELLS" in locks or existing:
                continue
        elif name == "ELECTRICAL_UPSIZE":
            by_instance = {row["instance"]: row for row in existing}
            # A post-route X2 must not replace an earlier X1→X2 request with
            # X2→X4. The replay starts from the same original CTS driver.
            for row in requested:
                prior = by_instance.get(row["instance"])
                if not prior or prior["from"] == row["from"]:
                    by_instance[row["instance"]] = row
            requested = [by_instance[inst] for inst in sorted(by_instance)]
        if requested != existing:
            measured[name] = requested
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


def _alternate_changes(e, category, verdict, locks):
    changes = {}
    if category == "antenna" and TECHNOLOGY["capabilities"]["antennaRepairMode"] == "buffer_isolation":
        sources = verdict.get("antenna_sources") or {}
        for key, field in (("ANTENNA_BUFFER_PORTS", "ports"), ("ANTENNA_BUFFER_MACRO_OUTPUTS", "macro_outputs"),
                           ("ANTENNA_BUFFER_MACRO_TIES", "macro_tie_inputs")):
            if key not in locks and sources.get(field) and e.config.get(key) != ["*"]:
                if "BUF_X4" not in e.config.get("ADDITIONAL_DONT_USE_CELLS", []):
                    changes[key] = ["*"]
            elif sources.get(field) and e.config.get(key) == ["*"] and field != "macro_tie_inputs":
                _closer_isolation(e.config, locks, changes)
    elif category == "electrical":
        locks = canonical_parameters(locks)
        for check, key, margin in (
            ("max_cap", "GRT_CAP_MARGIN_PCT", "CAP_MARGIN"),
            ("max_slew", "GRT_SLEW_MARGIN_PCT", "SLEW_MARGIN"),
        ):
            if key in locks or (verdict.get("electrical_checks") or {}).get(check, {}).get("status") != "violations":
                continue
            # Keep the existing spelling in old, already admitted configurations.
            key = next((old for old, new in ALIASES.items() if new == key and old in e.config), key)
            current = e.config.get(key, e.config.get(margin, 0))
            step = next((value for value in (15, 25, 40, 60) if value > current), None)
            if step is not None:
                changes[key] = step
    elif category == "routing_congestion" and "PLACE_DENSITY" not in locks:
        density = e.config.get("PLACE_DENSITY", DEFAULT_DENSITY)
        minimum = e.config.get("CORE_UTILIZATION", 0) / 100
        if density - 0.05 > max(minimum, 0.05):
            changes["PLACE_DENSITY"] = round(density - 0.05, 4)
    # Grid shorts require an actual pin/rail location and orientation. No blind
    # density or Tcl change can fix a short at a fixed macro edge.
    return changes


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
    verdict = bridge.verdict or {}
    pivot = strategy_change(e, failure, verdict)
    if failure:
        candidate = _stage_repair(e, failure, locks, pivot)
        if candidate:
            return candidate
    key = "HOLD_SLACK_MARGIN"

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

    if (verdict.get("electrical_repair") or {}).get("overloaded_clock_buffers") and "ELECTRICAL_UPSIZE" not in locks:
        # A new CTS invalidates instance names. Do not combine this with a
        # measured per-instance patch from the previous tree.
        for knob, steps in (("CTS_CLUSTER_SIZE", (8, 4, 2)), ("CTS_CLUSTER_DIAMETER", (40, 20, 10, 5))):
            if knob in locks:
                continue
            for value in steps:
                if value < e.config.get(knob, float("inf")):
                    proposal = new_candidate({knob:value},
                        "Share the load on maximum-drive clock outputs by tightening sink clustering. "
                        "Resume from placement and recheck skew, setup, hold, DRV and DRC.")
                    if proposal:
                        return proposal

    if pivot and not (verdict.get("measured_repairs") or {}).get("DRC_CELL_REPLACEMENTS"):
        changes = _alternate_changes(e, pivot["category"], verdict, locks)
        candidate = new_candidate(changes, pivot["instruction"])
        if candidate:
            return {**candidate, "basis": "exploratory_parameter", "evidence_refs": pivot["evidence_refs"]}
    if failure:
        return None
    measured = _measured_repairs(e, verdict, locks)
    if measured:
        # A placement/clock change invalidates the measured driver identities.
        # Keep the complete instance batch in verdict.json for review. Use
        # native load margins until the new routed netlist has been measured.
        deferred = None
        if "ELECTRICAL_UPSIZE" in measured and measured.keys() - {"ELECTRICAL_UPSIZE", "DRC_CELL_REPLACEMENTS"}:
            deferred = dict(parameter="ELECTRICAL_UPSIZE", count=len(measured["ELECTRICAL_UPSIZE"]),
                            reason="CTS will be rebuilt. Remeasure the drivers before sizing individual instances.")
            measured = {k: v for k, v in measured.items() if k != "ELECTRICAL_UPSIZE"}
            measured.update(_alternate_changes(e, "electrical", verdict, locks))
        candidate = new_candidate(
            measured,
            "Use [\"*\"] for each affected antenna class to cover changes in routing. Check legality, timing, electrical limits and DRC."
            if ANTENNA_HOOKS.keys() & measured.keys() else
            "Apply measured backend repairs for the electrical or timing findings and rerun independent checks.",
        )
        if candidate:
            if "ANTENNA_BUFFER_INSET_UM" in measured:
                candidate["reason"] = ("Wildcard isolation left antenna violations. Move isolation buffers closer "
                                       "to the source, legalize, reroute and repeat independent signoff.")
            if "DRC_CELL_REPLACEMENTS" in measured:
                candidate["reason"] = ("Reuse the latest compatible checkpoint and remap only the proven cell-local "
                                       "DRC masters before global routing. Recheck placement, timing, electrical and DRC.")
                candidate["cells"] = verdict.get("cell_drc_sources", [])
            if deferred:
                candidate["deferred"] = deferred
            return candidate
    layout = verdict.get("layout_verification") or {}
    categories = layout.get("categories") or {}
    # KLayout measures GDS geometry independently of the router's antenna
    # checks. Try one compact floorplan to shorten exposed metal. Re-run
    # the entire physical flow, including extracted timing and applicable decks.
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
    if pivot and pivot["category"] == "electrical":
        return None
    for check, parameter in (("max_cap", "CAP_MARGIN"), ("max_slew", "SLEW_MARGIN")):
        if (verdict.get("electrical_checks") or {}).get(check, {}).get("status") != "violations":
            continue
        if parameter in locks:
            continue
        for margin in (8, 15, 25, 35, 45, 60):
            if margin > e.config.get(parameter, 0):
                candidate = new_candidate(
                    {parameter: margin},
                    f"Increase the {check} repair margin and remeasure the final extracted load.",
                )
                if candidate:
                    return {**candidate, "basis": "exploratory_parameter"}
    return None
