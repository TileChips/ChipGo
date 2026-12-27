"""Named coverage witnesses from a frozen test's actual simulation output."""

import re


def parse_coverage_bins(contract, text):
    required = contract.get("coverage_bins") or {}
    if not isinstance(required, dict) or any(
        not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,79}", k)
        or type(v) is not int
        or v < 1
        for k, v in required.items()
    ):
        raise ValueError("Invalid required coverage bins")
    observed = {}
    formats = []
    normalized = []
    for line in text.splitlines():
        alias = re.fullmatch(
            r"\s*COVERAGE_BIN ([A-Za-z][A-Za-z0-9_]{0,79}) (\d+)\s*", line
        )
        if alias:
            line = f"COVERAGE_HIT {alias[1]} count={alias[2]}"
            formats.append("coverage-bin")
        normalized.append(line)
    text = "\n".join(normalized)
    for key, amount in re.findall(
        r"^COVERAGE_HIT ([A-Za-z][A-Za-z0-9_]{0,79}) count=(\d+)\s*$", text, re.M
    ):
        if key in observed:
            raise ValueError("Duplicate coverage witness: " + key)
        observed[key] = int(amount)
    missing = [
        key for key, minimum in required.items() if observed.get(key, 0) < minimum
    ]
    return dict(
        source="simulation-witnesses",
        required=required,
        hits=observed,
        missing=missing,
        passed=not missing,
        normalized_formats=sorted(set(formats)),
    )
