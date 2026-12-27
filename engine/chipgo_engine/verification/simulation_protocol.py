"""Parse the versioned simulation transcript without inferring missing checks."""

import json
import re
from pathlib import Path

PROTOCOL = json.loads(
    (Path(__file__).resolve().parents[1] / "simulation-protocol.json").read_text()
)


def parse_simulation_checks(text):
    values = []
    formats = []
    errors = []
    patterns = [
        (
            "functional-pass",
            r"(?im)^\s*FUNCTIONAL_PASS\b[^\r\n]*?\bchecks\s*=\s*(\d+)\b",
        ),
        (
            "testbench-summary",
            r"(?im)^\s*(?:tb\w*|testbench)[^\r\n]*?\b(\d+)\s+checks\b",
        ),
    ]
    for label, pattern in patterns:
        for value in re.findall(pattern, text or ""):
            values.append(int(value))
            formats.append(label)
    for passed, total in re.findall(
        r"(?im)^\s*CHECKS_PASSED\s*=\s*(\d+)\s+CHECKS_TOTAL\s*=\s*(\d+)\s*$", text or ""
    ):
        if int(passed) != int(total):
            errors.append("partial_checks")
        values.append(int(total))
        formats.append("passed-total")
    # An isolated CHECKS=N is not a success summary. Require explicit FAILS.
    for count, fails in re.findall(
        r"(?im)^\s*CHECKS\s*=\s*(\d+)\s+FAILS\s*=\s*(\d+)\s*$", text or ""
    ):
        if int(fails) != 0:
            errors.append("failed_checks")
        values.append(int(count))
        formats.append("checks-fails")
    if len(set(values)) > 1:
        errors.append("conflicting_check_counts")
    return dict(
        count=values[0] if values and not errors else None,
        formats=sorted(set(formats)),
        errors=sorted(set(errors)),
    )
