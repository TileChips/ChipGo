"""A single, immutable benchmark contract shared by execution and acceptance.

The old flow kept the prose task requirement and the simulator contract as
independent JSON blobs.  This module deliberately treats them as one contract
and exposes the small amount of derived evidence that an independent verifier
needs.  It is dependency free so it can also be used by release/diagnostic
scripts.
"""
from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from pathlib import Path

RESULT_STATUSES = (
    "PASS",
    "PASS_WITH_LIMITATIONS",
    "INCOMPLETE",
    "FAIL",
    "INVALID_BENCHMARK",
)


@dataclass(frozen=True)
class BenchmarkSpec:
    """Typed facade for callers that want a named specification object."""
    data: dict

    @classmethod
    def from_input(cls, input_dir: Path, contract_override: dict | None = None):
        return cls(load(input_dir, contract_override))

    def get(self, key, default=None):
        return self.data.get(key, default)

    def __getitem__(self, key):
        return self.data[key]

    def to_dict(self):
        return dict(self.data)


def _read(path: Path, default=None):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def _read_yaml(path: Path, default=None):
    try:
        import yaml
        value = yaml.safe_load(path.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else default
    except (OSError, ValueError, ImportError):
        return default


def _sha(path: Path) -> str | None:
    try:
        h = hashlib.sha256()
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return None


def _canonical(value) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def declared_checks(*values) -> int | None:
    """Extract an explicitly frozen check count from task/contract text."""
    patterns = (
        r"\bchecks\s*=\s*(\d+)",
        r"\b(\d+)\s+checks\b",
        r"\bchecks\s*:\s*(\d+)",
    )
    for value in values:
        if isinstance(value, bool):
            continue
        if isinstance(value, int) and value >= 0:
            return value
        if isinstance(value, dict):
            for key in ("expected_checks", "check_count", "test_count", "checks"):
                found = declared_checks(value.get(key))
                if found is not None:
                    return found
        if isinstance(value, str):
            for pattern in patterns:
                match = re.search(pattern, value, re.IGNORECASE)
                if match:
                    return int(match.group(1))
    return None


def observed_checks(text: str) -> int | None:
    from verification.simulation_protocol import parse_simulation_checks
    return parse_simulation_checks(text)['count']


def contract_hash(input_dir: Path, contract: dict | None) -> str | None:
    """Hash the frozen oracle, including test data, independent of run output."""
    if not contract:
        return None
    files = []
    tb = contract.get("testbench")
    if isinstance(tb, str):
        path = (input_dir / tb).resolve()
        if path.is_file() and path.is_relative_to(input_dir.resolve()):
            files.append((tb.replace("\\", "/"), _sha(path)))
    for item in oracle_files(contract):
        if not isinstance(item, dict):
            continue
        rel = item.get("source")
        path = (input_dir / rel).resolve() if isinstance(rel, str) else None
        if path and path.is_file() and path.is_relative_to(input_dir.resolve()):
            files.append((rel.replace("\\", "/"), _sha(path)))
    declared = contract.get("test_vector_hash") or contract.get("vector_hash")
    payload = {"files": sorted(files), "declared": declared}
    return hashlib.sha256(_canonical(payload)).hexdigest()


def oracle_hash_mismatch(input_dir: Path, contract: dict | None) -> bool:
    """Validate an optional declared vector hash against the frozen oracle files."""
    if not contract:
        return False
    declared = contract.get("test_vector_hash") or contract.get("vector_hash")
    if not declared:
        return False
    input_dir = Path(input_dir).resolve()
    candidates = []
    tb = contract.get("testbench")
    if not oracle_files(contract) and isinstance(tb, str):
        path = (input_dir / tb).resolve()
        if path.is_file() and path.is_relative_to(input_dir):
            candidates.append(_sha(path))
    for item in oracle_files(contract):
        rel = item.get("source") if isinstance(item, dict) else None
        path = (input_dir / rel).resolve() if isinstance(rel, str) else None
        if path and path.is_file() and path.is_relative_to(input_dir):
            candidates.append(_sha(path))
    return declared not in candidates


def oracle_files(contract):
    data = (contract or {}).get('data_files') or []
    if isinstance(data, dict):
        return [dict(source=source, target=target) for target, source in data.items()]
    return [dict(source=item, target=item) if isinstance(item, str) else item for item in data]


def oracle_identity_errors(input_dir, contract):
    """Validate byte identity before simulation, not only at final signoff."""
    root = Path(input_dir).resolve()
    errors, targets = [], set()
    for item in oracle_files(contract):
        rel, target = item.get('source'), item.get('target')
        p = (root / rel).resolve() if isinstance(rel, str) else None
        if (not p or not p.is_relative_to(root) or not p.is_file() or
                (root / rel).is_symlink()):
            errors.append('data_file:'+str(rel))
            continue
        if (not isinstance(target, str) or not target or Path(target).is_absolute() or
                '..' in target.replace('\\', '/').split('/') or target in targets):
            errors.append('data_target:'+str(target))
        targets.add(str(target))
        if item.get('sha256') and item['sha256'] != _sha(p):
            errors.append('data_hash:'+str(rel))
    if oracle_hash_mismatch(root, contract):
        errors.append('vector_hash')
    return errors


def load(input_dir: Path, contract_override: dict | None = None) -> dict:
    """Build the canonical spec and report contract conflicts without mutating inputs."""
    input_dir = Path(input_dir).resolve()
    config = _read(input_dir / "config.json", {}) or {}
    contract_is_override = contract_override is not None
    contract = contract_override if contract_is_override else (_read(input_dir / "verification-contract.json", {}) or _read_yaml(input_dir / "benchmark.yaml", {}) or {})
    generated = _read(input_dir / "benchmark-spec.json", {}) or {}
    task = _read(input_dir / "task-requirements.json", {}) or {}
    definition = ((task.get("requirements") or {}).get("definition") or {})
    expected = declared_checks(contract, generated.get("expected_checks"), definition, task.get("acceptanceScope"), definition.get("functionalSpec")) if contract_is_override else declared_checks(generated.get("expected_checks"), contract, definition, task.get("acceptanceScope"), definition.get("functionalSpec"))
    explicit = declared_checks(contract)
    if explicit is not None:
        expected = explicit
    conflicts = list(generated.get("contract_conflicts") or [])
    # The implementation config is intentionally mutable within the admitted
    # repair policy; its hash is evidence, never a contract conflict.
    config_hash = hashlib.sha256(_canonical(config)).hexdigest()
    task_expected = declared_checks(definition, task.get("acceptanceScope"), definition.get("functionalSpec"))
    baseline = contract.get('reference_baseline_checks') if task.get('acceptanceSource') == 'maintainer' else None
    compared_count = baseline if type(baseline) is int else explicit
    if compared_count is not None and task_expected is not None and compared_count != task_expected:
        conflicts.append("task_and_contract_check_count_differ")
    oracle = contract_hash(input_dir, contract)
    artifact_contract = contract.get("artifact_contract", {}) if isinstance(contract, dict) else {}
    parasitic_contract = artifact_contract.get("parasitics", {}) if isinstance(artifact_contract, dict) else {}
    if not isinstance(parasitic_contract, dict):
        parasitic_contract = {}
    # Earlier flow reports may keep extracted parasitics embedded in the final ODB by
    # default.  Independent SPEF remains an optional delivery form, never an
    # implicit reason to call an otherwise valid run a tool failure.
    accepted_parasitics = parasitic_contract.get("accepted_forms") or ["odb_embedded", "spef"]
    if not isinstance(accepted_parasitics, list):
        accepted_parasitics = ["odb_embedded", "spef"]
    artifact_contract = {
        **artifact_contract,
        "parasitics": {
            **parasitic_contract,
            "accepted_forms": accepted_parasitics,
            "independent_spef_required": bool(parasitic_contract.get("independent_spef_required") or parasitic_contract.get("require_independent_spef") or parasitic_contract.get("independent_spef")),
        },
    }
    return {
        "schema": 1,
        "top": config.get("DESIGN_NAME"),
        "clock_port": config.get("CLOCK_PORT"),
        "period": config.get("CLOCK_PERIOD"),
        "config": config,
        "contract": contract,
        "task": task,
        "expected_checks": expected,
        "task_expected_checks": task_expected,
        "oracle_hash": oracle,
        "oracle_hash_mismatch": oracle_hash_mismatch(input_dir, contract),
        "contract_hash": hashlib.sha256(_canonical(contract)).hexdigest() if contract else None,
        "config_hash": config_hash,
        "conflicts": conflicts,
        "physical_reports": [
            "gds", "def", "lef", "odb", "nl", "sdc",
            "metrics", "route_drc", "magic_drc", "klayout_drc", "lvs", "xor",
            "parasitics",
        ],
        "artifact_contract": artifact_contract,
    }


def status(*, passed: bool, invalid: bool = False, incomplete: bool = False,
           limitations: bool = False) -> str:
    if invalid:
        return "INVALID_BENCHMARK"
    if incomplete:
        return "INCOMPLETE"
    if passed and limitations:
        return "PASS_WITH_LIMITATIONS"
    return "PASS" if passed else "FAIL"

