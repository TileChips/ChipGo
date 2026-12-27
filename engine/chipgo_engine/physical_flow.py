"""Advance a versioned flow only after the configured stage has produced its evidence."""

import time
from pathlib import Path
from typing import Protocol

from tool_runtime import HERE, read, save, sha
from flow_contract import STAGES


class StageAdapter(Protocol):
    """Bindings declare typed inputs and outputs in the frozen profile.
    Adapters execute, collect evidence, and publish their native checkpoints."""

    requires_power: bool
    def metrics(self, engine) -> dict: ...
    def metric_index(self, engine, phase, *, verify=False) -> list: ...
    def review_sources(self, engine, phase) -> list: ...
    def review_metric_files(self, engine, phase) -> list: ...
    def review_metrics(self, engine, phase, claims) -> dict: ...
    def power_evidence(self, engine) -> dict | None: ...
    def checkpoint_options(self, engine, changes=None) -> dict: ...
    def repair(self, bridge, action, args, supervised) -> dict: ...
    def repair_parameters(self) -> dict: ...
    def repair_observation(self, engine) -> dict | None: ...
    def preflight(self, job: Path, timeout: int) -> dict: ...
    def validate_attempt(self, base: dict, changes: dict, input_dir: Path) -> None: ...
    def prepare_attempt(self, target: Path, config: dict) -> dict: ...
    def restore(self, engine, target: Path, selection: dict, source_job: Path | None) -> dict: ...
    def timing_evidence(self, engine) -> dict: ...
    def run_stage(self, engine, stage: str) -> dict: ...
    def publish(self, engine, stage: str, status: str, result: dict) -> None: ...


def project_records(adapter, project, job):
    if project and not adapter:
        from project_stage_records import ProjectStages
        return ProjectStages(project, job)
    return None


def backend_for(engine):
    adapter = getattr(engine, 'adapter', None)
    if adapter is not None:
        return adapter
    from orfs_adapter import OrfsAdapter
    return OrfsAdapter()


def registered_adapter(profile, schema):
    """Use the same frozen dispatch rules at launch and after idle release."""
    providers = read(HERE/'flow-providers.json')
    spec = profile or {}
    name = spec.get('id', providers['builtin'][providers['default']])
    if name in providers['builtin'].values():
        from common import ORFS_PROFILE, PINS
        if 'adapters' in spec or name != ORFS_PROFILE:
            raise ValueError('Frozen ORFS profile differs from this engine process')
        if spec.get('toolchain'):
            from toolchain import LOCK
            if spec['toolchain']['lock'] != LOCK:
                raise ValueError('Frozen toolchain differs from this engine')
        if spec.get('version', PINS['image_id']) != PINS['image_id']:
            raise ValueError('Frozen ORFS image differs from this engine')
        if schema != 1 and spec.get('schema', schema) != schema:
            raise ValueError('Frozen stage definition version differs from this engine')
        return None
    if not spec.get('adapters') or schema != 2 or spec.get('schema', schema) != schema:
        raise ValueError('Frozen stage definition version differs from this engine')
    from script_flow import script_adapter
    return script_adapter(spec)


def execute_stage(engine, stage, adapter: StageAdapter):
    index = engine.physical_stage_index
    if engine.failed or index >= len(STAGES) or STAGES[index] != stage:
        raise ValueError('Stage is out of sequence: ' + stage)
    engine.phase = stage
    started = time.monotonic()
    started_at_ms = time.time_ns() // 1_000_000
    profile = engine.flow_profile
    receipt = engine.work / (stage + '-execution.json')
    save(
        receipt,
        dict(
            stage=stage,
            flowSchema=2,
            flowProfile=profile['id'],
            tools=profile['stages'][stage],
            status='running',
            started_at_ms=started_at_ms,
        ),
    )
    with engine.stage_commands(stage):
        try:
            result = adapter.run_stage(engine, stage)
        except (OSError, ValueError, TypeError, KeyError) as error:
            result = dict(returncode=1, error=str(error), failure_category='stage_evidence')
    engine.failed = result.get('returncode') != 0
    result.update(
        passed=not engine.failed,
        stage=stage,
        flowSchema=2,
        flowProfile=profile['id'],
        tools=profile['stages'][stage],
        started_at_ms=started_at_ms,
    )
    result.setdefault('seconds', round(time.monotonic() - started, 3))
    if not engine.failed:
        engine.physical_stage_index = index + 1
        engine.stage_index = 3 if stage == 'signoff' else 2 if index >= STAGES.index('route') else 1
        engine.latest_checkpoint = dict(stage=stage, completed=index + 1, total=len(STAGES))
    status = 'failed' if engine.failed else 'awaiting_acceptance' if stage == 'signoff' else 'completed'
    result['status'] = status
    save(receipt, result)
    try:
        adapter.publish(engine, stage, status, result)
    except (OSError, ValueError, TypeError, KeyError) as error:
        engine.failed = True
        engine.physical_stage_index = index
        engine.stage_index = 2 if index > STAGES.index('route') else 1 if index else 0
        engine.latest_checkpoint = (
            dict(stage=STAGES[index - 1], completed=index, total=len(STAGES)) if index else None
        )
        result.update(
            returncode=1,
            passed=False,
            status='failed',
            failure_category='stage_publication',
            error=str(error),
        )
        save(receipt, result)
    if stage == 'signoff' and not engine.failed:
        record_signoff_delivery(engine.work)
    return engine.event(stage, result)


def record_signoff_delivery(work):
    receipt = work/'signoff-execution.json'
    save(work/'signoff-receipt.json',dict(stage='signoff',
         delivery=dict(status='collected',report=receipt.name,sha256=sha(receipt)),
         checks=dict(status='pending'),acceptance=dict(status='pending')))


def metric_index(engine, phase, *, verify=False):
    return backend_for(engine).metric_index(engine, phase, verify=verify)


def select_metrics(engine, phase, ids):
    available = metric_index(engine,phase,verify=True)
    index = {row['id']:row for row in available}
    if ids is None:
        ids = list(index)
    if not isinstance(ids,list) or any(not isinstance(key,str) for key in ids):
        raise ValueError('metric_ids must contain current-phase metric identifiers')
    if any(key not in index for key in ids):
        raise ValueError('Metric does not belong to the current run, attempt and phase')
    selected = [index[key] for key in dict.fromkeys(ids)]
    checked = set()
    for row in selected:
        for ref in (row['source'],row.get('report')):
            if not ref or ref['path'] in checked:
                continue
            file = (engine.job/ref['path']).resolve()
            if not file.is_relative_to(engine.work) or not file.is_file() or sha(file)!=ref['sha256']:
                raise ValueError('Metric source is missing or changed: '+ref['path'])
            checked.add(ref['path'])
    return selected


def review_metric_files(engine, phase):
    return backend_for(engine).review_metric_files(engine, phase)
