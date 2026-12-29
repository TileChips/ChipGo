"""Publish one authoritative acceptance result to every legacy projection.

The verifier owns the verdict, while the desktop and the old Harness bridge
also consume summary/status files.  Keeping those files in sync in each caller
made it possible for a later verifier run to update ``verdict.json`` while the
old ``summary.json`` still claimed PASS.  This module is the single publish
boundary used by both the verifier and the bridge.

There is no multi-file atomic rename primitive on Windows. Each file is
written through a same-directory temporary file; all four records carry the
same ``acceptance_id`` and the three projection files carry the canonical
verdict hash. Readers and diagnostics can identify a partially published
generation instead of silently treating a mixed snapshot as a new result.
"""

from __future__ import annotations

import json
import hashlib
import os
import tempfile
import time
import uuid
from pathlib import Path

from tool_runtime import read, save, sha, publish_path
from file_lock import exclusive_lock


def repair_publication(job, work, verdict, acceptance_id):
    """Close only a repair whose exact current-attempt evidence was verified."""
    filename = job / 'repair-attempts.json'
    if not filename.exists():
        return None
    repairs = read(filename)
    attempt = int(work.name.split('-', 1)[1])
    current = next((r for r in repairs if r.get('attempt') == attempt), None)
    if not current:
        return repairs
    physical = verdict.get('verification_policy') == 'physical-signoff'
    successful = (physical or verdict.get('functional_pass') is True) and all(verdict.get(k) is True for k in ('passed', 'physical_pass', 'timing_pass')) and verdict.get('verifier_exit', 0) == 0
    successful = successful and (verdict.get('acceptance_schema') != 2 or verdict.get('electrical_pass') is True)
    file_hashes = {}
    try:
        for name in (('synthesis-admission.json',) if physical else ('rtl-functional/verdict.json', 'synthesis-admission.json')):
            p = work / name
            recorded = read(p)
            actual = verdict.get('rtl' if name.startswith('rtl-') else 'gate', {}) if recorded.get('deferred') else recorded
            if actual.get('passed') is not True: successful = False
            file_hashes[name] = sha(p)
        for stage in ('synthesis', 'route', 'signoff'):
            p = work / (stage + '-execution.json')
            if read(p).get('returncode') != 0: successful = False
            file_hashes[p.name] = sha(p)
        for phase in ('route', 'signoff'):
            p = work / ('harness-review-' + phase + '.json')
            review = read(p)
            if review.get('attempt') != attempt or not review.get('evidence'): successful = False
            for ref in review.get('evidence', []):
                target = (job / ref['path']).resolve()
                if not target.is_relative_to(work):
                    successful = False
                elif phase == 'route' and target == work / 'input/runs/flow/final/metrics.json':
                    # Final metrics are published at signoff. The
                    # immutable route execution/review snapshots remain evidence.
                    if not target.is_file(): successful = False
                elif sha(target) != ref['sha256']:
                    successful = False
            file_hashes[p.name] = sha(p)
        lock = read(work / 'input-lock.json')
        for rel, expected in lock.items():
            p = (work / 'input' / rel).resolve()
            if not p.is_relative_to(work / 'input') or sha(p) != expected: successful = False
        file_hashes['input-lock.json'] = sha(work / 'input-lock.json')
    except (OSError, ValueError, KeyError, TypeError):
        successful = False
    status = 'passed' if successful else 'failed' if verdict.get('passed') is False else 'pending'
    current['reacceptance'] = dict(required=True, status=status, attempt=attempt,
        acceptance_id=acceptance_id, evidence=file_hashes,
        next_actions=[] if successful else ['inspect-current-attempt-evidence', 'independent_verify'])
    if successful:
        for repair in repairs:
            if type(repair.get('attempt')) is int and repair['attempt'] < attempt and repair.get('reacceptance', {}).get('status') != 'passed':
                repair['reacceptance'] = {**repair.get('reacceptance', {}), 'status':'superseded', 'superseded_by_attempt':attempt, 'acceptance_id':acceptance_id}
    quality = verdict.get('agent_process_quality')
    if isinstance(quality, dict):
        unresolved = any(r.get('reacceptance', {}).get('status') not in ('passed', 'superseded') for r in repairs)
        if 'event_schema_completeness' in quality:
            quality['unaccepted_repair'] = unresolved
        elif not unresolved:
            quality.pop('failed_repair_penalty', None)
            if 'base_score' in quality: quality['score'] = quality['base_score']
        else:
            quality['failed_repair_penalty'] = .5
            quality['score'] = min(quality.get('score', 0), .5)
    verdict['repair_reacceptance'] = dict(status=status, attempt=attempt, acceptance_id=acceptance_id)
    return repairs

def _status(verdict: dict) -> str:
    result = verdict.get("result_status")
    if isinstance(result, str) and result:
        return result
    return "PASS" if verdict.get("passed") is True else "FAIL"


def _terminal_state(verdict: dict) -> str:
    return "passed" if verdict.get("passed") is True else "failed"


def read_desktop_status(job):
    try:
        return read(job/'desktop-status.json')
    except FileNotFoundError:
        return {}


def recover_failed_verdict(job, work, attempt):
    """Recover only a published, evidence-bound failure for this exact attempt."""
    try:
        file = work/'verdict.json'
        if not file.is_file() or work != job/f'attempt-{attempt:02d}':
            return None
        payload = file.read_bytes()
        verdict = json.loads(payload)
        if not isinstance(verdict, dict):
            return None
        if verdict.get('result_status') != 'FAIL' or verdict.get('passed') is not False or not verdict.get('acceptance_id'):
            return None
        digest = hashlib.sha256(payload).hexdigest()
        for name, ordinal in [('summary.json','attempts'), ('status.json','attempt')]:
            projection = read(job/name) if (job/name).is_file() else {}
            if (isinstance(projection,dict) and projection.get(ordinal) == attempt and projection.get('acceptance_id') == verdict['acceptance_id']
                    and projection.get('verdict_sha256') == digest):
                break
        else:
            return None
        execution = work/'verify-execution.json'
        receipt = read(execution) if execution.is_file() else None
        if not isinstance(receipt, dict) or receipt.get('returncode') != 1:
            return None
        artifacts = verdict.get('artifacts') or {}
        if not isinstance(artifacts, dict) or 'gds' not in artifacts:
            return None
        for row in artifacts.values():
            if not isinstance(row,dict) or not isinstance(row.get('path'),str):
                return None
            target = (work/row['path']).resolve()
            if not target.is_relative_to(work.resolve()) or not target.is_file() or sha(target) != row.get('sha256'):
                return None
        return verdict
    except (OSError, ValueError):
        return None


def publish_acceptance(job, work, verdict: dict, *, summary_patch: dict | None = None,
                       status_patch: dict | None = None,
                       desktop_patch: dict | None = None) -> dict:
    with exclusive_lock(Path(job)/'.acceptance-status.lock'):
        return _publish_acceptance(job, work, verdict, summary_patch=summary_patch,
                                   status_patch=status_patch, desktop_patch=desktop_patch)


def _publish_acceptance(job, work, verdict, *, summary_patch, status_patch, desktop_patch):
    """Publish a verifier result and all four projections as one generation.

    ``work`` is the current ``attempt-NN`` directory.  The returned object is
    the verdict written to disk and includes the generation identity.  The
    function intentionally does not derive a PASS from status or summary;
    ``verdict`` is always the authority.
    """
    job = Path(job).resolve()
    work = Path(work).resolve()
    if not work.is_relative_to(job):
        raise ValueError("Acceptance directory must be inside the run")
    if not isinstance(verdict, dict):
        raise ValueError("Acceptance result must be a JSON object")
    if verdict.get('acceptance_schema') == 2 and verdict.get('electrical_pass') is not True and verdict.get('passed') is True:
        raise ValueError('Independent electrical evidence is required to publish PASS')

    acceptance_id = str(verdict.get("acceptance_id") or uuid.uuid4())
    result_status = _status(verdict)
    published_at = time.time()
    next_verdict = dict(verdict)
    next_verdict.update({
        "acceptance_id": acceptance_id,
        "result_status": result_status,
        "acceptance_updated_at": published_at,
    })
    # Work on a private nested value: callers retain the original verifier result.
    next_verdict = json.loads(json.dumps(next_verdict))
    repairs = repair_publication(job, work, next_verdict, acceptance_id)

    # Refreshing the run summary for an existing verdict should not invalidate
    # a stage manifest or cause the workspace to republish unchanged evidence.
    if summary_patch is not None and (work / "verdict.json").is_file():
        try:
            previous = read(work / "verdict.json")
        except (OSError, ValueError):
            previous = None
        if isinstance(previous, dict):
            previous_at = previous.get("acceptance_updated_at")
            if type(previous_at) in (int, float) and previous == {
                    **next_verdict, "acceptance_updated_at": previous_at}:
                published_at, next_verdict = previous_at, previous

    verdict_payload = (json.dumps(next_verdict, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode()
    verdict_hash = hashlib.sha256(verdict_payload).hexdigest()

    manifest = read(job / "manifest.json") if (job / "manifest.json").exists() else {}
    old_summary = read(job / "summary.json") if (job / "summary.json").exists() else {}
    old_status = read(job / "status.json") if (job / "status.json").exists() else {}
    old_desktop = read_desktop_status(job)
    attempt = old_status.get("attempt")
    if not isinstance(attempt, int):
        try:
            attempt = int(work.name.split("-", 1)[1])
        except (ValueError, IndexError):
            attempt = old_summary.get("attempts")

    try:
        evidence_root = job.parent.parent  # .../desktop/eda/.runtime
        verdict_rel = str((work / "verdict.json").relative_to(evidence_root.parent)).replace("\\", "/")
    except ValueError:
        verdict_rel = str(work / "verdict.json")
    summary = {
        **old_summary,
        "tag": old_summary.get("tag") or job.name,
        "benchmark": old_summary.get("benchmark") or manifest.get("benchmark"),
        "mode": old_summary.get("mode") or manifest.get("mode"),
        "scenario": old_summary.get("scenario") or manifest.get("scenario"),
        "acceptance_evaluated": True,
        "passed": next_verdict.get("passed"),
        "rtl2gds_complete": next_verdict.get("rtl2gds_complete"),
        "result_status": result_status,
        "invalid_benchmark": bool(next_verdict.get("invalid_benchmark")),
        "functional_pass": next_verdict.get("functional_pass"),
        "verification_policy": next_verdict.get("verification_policy"),
        "physical_pass": next_verdict.get("physical_pass"),
        "timing_pass": next_verdict.get("timing_pass"),
        "electrical_pass": next_verdict.get("electrical_pass"),
        "lvs_mode": next_verdict.get("lvs_mode"),
        "lvs_pass": next_verdict.get("lvs_pass"),
        "attempts": attempt,
        "verdict": verdict_rel,
        "verdict_sha256": verdict_hash,
        "acceptance_id": acceptance_id,
        "acceptance_updated_at": published_at,
    }
    if summary_patch:
        summary.update(summary_patch)

    status = {
        **old_status,
        "acceptance_evaluated": True,
        "passed": next_verdict.get("passed"),
        "result_status": result_status,
        "acceptance_id": acceptance_id,
        "verdict_sha256": verdict_hash,
        "acceptance_updated_at": published_at,
    }
    if status_patch:
        status.update(status_patch)

    desktop = {
        **old_desktop,
        "state": _terminal_state(next_verdict),
        "acceptance_evaluated": True,
        "passed": next_verdict.get("passed"),
        "result_status": result_status,
        "acceptance_id": acceptance_id,
        "verdict_sha256": verdict_hash,
        "acceptance_updated_at": published_at,
    }
    if desktop_patch:
        desktop.update(desktop_patch)

    # Stage all snapshots before replacing any of the projections.  Every
    # individual replacement is atomic; matching acceptance_id/hash lets the
    # readers detect a process interruption between replacements.
    staged = {
        work / "verdict.json": next_verdict,
        job / "summary.json": summary,
        job / "status.json": status,
        job / "desktop-status.json": desktop,
    }
    if repairs is not None:
        staged[job / 'repair-attempts.json'] = repairs
    # A later summary publication can refresh the verdict timestamp. Keep the
    # browsable copy and its checksum in the same publication as the original.
    stage = work/'stages/07-delivery-acceptance'
    stage_index = stage/'manifest.json'
    if stage_index.is_file():
        index = read(stage_index)
        if 'outputs/verdict.json' in index['files']:
            index['files']['outputs/verdict.json'].update(bytes=len(verdict_payload), sha256=verdict_hash)
            staged[stage/'outputs/verdict.json'] = next_verdict
            staged[stage_index] = index
    temps = []
    try:
        for target, value in staged.items():
            target.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=target.parent)
            with os.fdopen(fd, "wb") as stream:
                stream.write((json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode())
                stream.flush()
                os.fsync(stream.fileno())
            temps.append((Path(tmp_name), target))
        for tmp_name, target in temps:
            publish_path(tmp_name, target, replace=True)
        for directory in {target.parent for _, target in temps}:
            try:
                fd = os.open(directory, os.O_RDONLY)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
            except OSError:
                # Windows does not expose directory fsync on every volume;
                # individual os.replace calls remain atomic there.
                pass
    finally:
        for tmp_name, _ in temps:
            try:
                tmp_name.unlink()
            except FileNotFoundError:
                pass

    return next_verdict



def record_acceptance(engine, verdict):
    if getattr(engine, 'flow_schema', 1) != 2:
        return
    file = engine.work / 'signoff-receipt.json'
    receipt = read(file) if file.exists() else {'stage': 'signoff'}
    receipt['checks'] = {
        'source': verdict.get('verification_receipt') or 'verdict.json',
        'checks': list((verdict.get('checks') or verdict.get('physical_checks') or {}).keys()),
    }
    receipt['acceptance'] = {
        'status': verdict['result_status'],
        'id': verdict['acceptance_id'],
        'report': 'verdict.json',
        'sha256': sha(engine.work / 'verdict.json'),
    }
    save(file, receipt)
