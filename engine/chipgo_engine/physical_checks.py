"""Shared execution budget and durable receipts for independent physical checks."""
import math
import hashlib
import os
import json
import shutil
import time
import xml.etree.ElementTree as ET
from contextlib import contextmanager

from common import HERE, ORFS_LOCK_FILES, TECHNOLOGY, command, read, save, sha
from lvs_sram import SRAM_LVS_SCRIPTS

LEGACY_OUTER_SECONDS = 900
CLEANUP_SECONDS = 90


def signoff_budget(manifest):
    value = manifest.get('timeout_per_stage')
    return value if type(value) is int and 30<=value<=86400 else None


def verifier_identity():
    digest = hashlib.sha256()
    for file in ('verify.py','physical_checks.py','lvs_check.py','klayout_runtime.py','parallel_drc.py','well_geometry.py','constraint_checks.py','sta-coverage.tcl',
                 *ORFS_LOCK_FILES,*rule_dependencies('drc'),*TECHNOLOGY['lvs']['integrity'],
                 'lvs/read_report.py','lvs/write_reference.tcl',*SRAM_LVS_SCRIPTS):
        digest.update(bytes.fromhex(sha(HERE/file)))
    return digest.hexdigest()


def rule_dependencies(stage):
    bundle=TECHNOLOGY.get('signoffBundle')
    return ('platform_assets.py',bundle['file']) if bundle and (stage=='drc' or stage.startswith('lvs_')) else ()


def repeated_verification(work, timeout):
    """Require a new verifier, budget, or transient evidence for a failed attempt."""
    path=work/'verdict.json'
    if not path.is_file():
        return False
    verdict=read(path)
    if verdict.get('passed') is not False or verdict.get('verifier_identity')!=verifier_identity():
        return False
    if verdict.get('physical_timeout_seconds')!=timeout:
        return False
    for name, artifact in (verdict.get('artifacts') or {}).items():
        if name not in ('gds','odb','spef','sdc'):
            continue
        file=(work/artifact['path']).resolve()
        if not file.is_relative_to(work.resolve()) or not file.is_file() or sha(file)!=artifact['sha256']:
            return False
    if (verdict.get('layout_verification') or {}).get('review_status') == 'INCONCLUSIVE':
        return False
    compare=(verdict.get('physical_checks') or {}).get('lvs_compare') or {}
    if compare.get('status')=='tool_unavailable' and compare.get('tool')=='pinned_klayout':
        from klayout_runtime import command as klayout_command
        try:
            klayout_command()
        except (OSError,ValueError):
            return True
        return False
    return not any(row.get('status') in ('cancelled','monitor_error','out_of_memory','process_error')
                   for row in (verdict.get('physical_checks') or {}).values())


class PhysicalChecks:
    def __init__(self, work, out, timeout, artifacts, started, *, project_progress=True):
        self.work = work
        self.out = out
        self.timeout = timeout
        self.started = started
        self.artifacts = {name: row['sha256'] for name, row in artifacts.items()}
        self.receipts = {}
        self.project_progress = project_progress

    def record(self, stage, status, *, progress_started=None, **fields):
        self.receipts[stage] = dict(status=status, **fields)
        save(self.out/'physical-checks.json', dict(timeout_seconds=self.timeout, inputs=self.artifacts,
                                                  checks=self.receipts))
        self.progress(stage, status, progress_started)

    def progress(self, stage, status, started=None, log=None):
        if self.project_progress:
            now = time.monotonic()
            elapsed = now - (self.started if started is None else started)
            save(self.work/'verification-progress.json', dict(
                stage=stage, status=status, request_id=os.environ.get('EDA_BRIDGE_REQUEST_ID'),
                tag=self.work.parent.name, attempt=int(self.work.name.split('-')[-1]),
                receipt=(self.out/'physical-checks.json').relative_to(self.work).as_posix(),
                elapsed_seconds=round(elapsed, 2),
                started_at_ms=round((time.time() - elapsed) * 1000),
                budget_seconds=self.timeout,
                log_bytes=log.stat().st_size if log and log.is_file() else None))

    def run(self, stage, argv, log, reports, legacy_timeout, *, cache_inputs=None):
        dependencies={'stream':('gds',),'drc':('gds',),'drc_well':('gds',),'lvs_reference':('odb',),
                      'lvs_compare':('gds',),'lvs_report':('gds',)}.get(stage,tuple(self.artifacts))
        scripts={'drc':('verify.py','parallel_drc.py'),
                 'drc_well':('verify.py','parallel_drc.py','well_geometry.py'),'lvs_reference':('lvs/write_reference.tcl',),'lvs_compare':('lvs_check.py',),
                 'lvs_report':('lvs/read_report.py',)}.get(stage,('verify.py',))+ORFS_LOCK_FILES
        scripts+=rule_dependencies(stage)
        if stage.startswith('lvs_'):
            scripts+=tuple(TECHNOLOGY['lvs']['integrity'])
        if stage == 'lvs_reference':
            scripts += ('lvs_sram.py', 'lvs_check.py')
        if stage.startswith('lvs_sram_'):
            scripts+=SRAM_LVS_SCRIPTS+('lvs/read_report.py',)
        identity=dict(schema=1,stage=stage,inputs={key:self.artifacts.get(key) for key in dependencies},
                      scripts={name:sha(HERE/name) for name in scripts},
                      arguments=[str(arg).replace(str(self.out),'<CHECK>').replace('/work/'+self.out.relative_to(self.work).as_posix(),'<CHECK>') for arg in argv])
        # Container names are execution identity, not check semantics.
        if '--name' in identity['arguments']:
            identity['arguments'][identity['arguments'].index('--name')+1]='<CONTAINER>'
        for name in {'lvs_compare':('reference-supplies.cdl' if TECHNOLOGY['lvs'].get('referenceSupplies') else 'reference.cdl',),
                     'lvs_report':('layout.lvsdb',),
                     'lvs_sram_compare':('normalized-layout.gds','normalized-reference.cdl'),
                     'lvs_sram_report':('layout-sram.lvsdb',)}.get(stage,()):
            identity['inputs'][name]=sha(self.out/name) if (self.out/name).is_file() else None
        if cache_inputs:
            identity['source_views']=cache_inputs
        if stage == 'lvs_reference' and (self.out/'macro-library.cdl').is_file():
            identity['inputs']['macro-library.cdl'] = sha(self.out/'macro-library.cdl')
        cache_key=hashlib.sha256(json.dumps(identity,sort_keys=True).encode()).hexdigest()
        for previous in sorted(self.work.glob('verification-*/physical-checks.json')):
            if previous.parent==self.out or 'diagnostic' in previous.parent.name:continue
            receipt=read(previous).get('checks',{}).get(stage,{})
            if receipt.get('cache_key')!=cache_key or receipt.get('status') not in ('completed','passed','mismatch','violations'):
                continue
            sources=[previous.parent/file.name for file in (*reports,log)]
            if not all(file.is_file() and receipt.get('evidence',{}).get(file.relative_to(self.work).as_posix())==sha(file) for file in sources):continue
            for source,destination in zip(sources,(*reports,log)):
                shutil.copy2(source,destination)
            copied={file.relative_to(self.work).as_posix():sha(file) for file in (*reports,log)}
            self.record(stage,receipt['status'],returncode=0,seconds=0,cache_key=cache_key,evidence=copied,
                        reused_from=previous.relative_to(self.work).as_posix(),source_receipt_sha256=sha(previous),
                        saved_seconds=receipt.get('seconds',0))
            return self.receipts[stage]
        remaining = legacy_timeout if self.timeout is None else self.timeout-(time.monotonic()-self.started)
        stage_started=last_update=time.monotonic()
        self.record(stage, 'running', progress_started=stage_started,
                    remaining_seconds=round(max(0, remaining),2))

        def monitor():
            nonlocal last_update
            now=time.monotonic()
            if now-last_update>=5:
                self.progress(stage,'running',stage_started,log)
                last_update=now

        # Keep named containers until the executor captures exit and cgroup
        # evidence. The executor removes them after inspection.
        if argv[:2] == ['docker','run'] and '--name' in argv and '--rm' in argv:
            argv = list(argv)
            argv.remove('--rm')
        result = command(argv, log, remaining, monitor=monitor if self.project_progress else None) if remaining > 0 else dict(returncode=124, seconds=0)
        rc = result['returncode']
        category = result.get('failure_category')
        report_hashes = {file.relative_to(self.work).as_posix(): sha(file)
                    for file in (*reports, log) if file.is_file()}
        if rc:
            status = 'timeout' if rc == 124 else category or 'process_error'
            if (result.get('container_state') or {}).get('OOMObserved') is True:
                status = 'out_of_memory'
        else:
            status = 'completed' if all(file.is_file() and file.stat().st_size for file in reports) else 'missing_report'
        self.record(stage, status, returncode=rc, seconds=result['seconds'], evidence=report_hashes,
                    cache_key=cache_key,
                    remaining_at_start_seconds=round(max(0,remaining),2),
                    timeout_stage=stage if status=='timeout' else None,
                    container_state=result.get('container_state'), container_removed=result.get('container_removed'),
                    command=result.get('argv',argv))
        if status != 'completed':
            raise ValueError(f'{stage}: {status} (exit {rc}); see {self.out.name}/physical-checks.json')
        return self.receipts[stage]

    def outcome(self, stage, status, **fields):
        receipt = {**self.receipts[stage], **fields}
        receipt.pop('status', None)
        self.record(stage, status, **receipt)

    def require_time(self, stage):
        if self.timeout is not None and time.monotonic()-self.started >= self.timeout:
            self.outcome(stage, 'timeout', timeout_stage=stage)
            raise TimeoutError(f'{stage}: timeout during report parsing; see {self.out.name}/physical-checks.json')

    @contextmanager
    def parse_report(self, stage):
        self.require_time(stage)
        try:
            yield
        except TimeoutError:
            raise
        except (OSError, ValueError, KeyError, TypeError, ET.ParseError) as error:
            self.outcome(stage, 'invalid_report', error=str(error))
            raise
        self.require_time(stage)


def _violation_count(value):
    if type(value) is int and value >= 0:
        return value
    if type(value) is float and value.is_integer() and value >= 0:
        return int(value)
    return None


def antenna_check(metrics):
    nets = _violation_count(metrics.get('antenna__violating__nets'))
    pins = _violation_count(metrics.get('antenna__violating__pins'))
    if any(count is not None and count > 0 for count in (nets, pins)):
        status = 'violations'
    elif nets == 0 and pins == 0:
        status = 'passed'
    else:
        status = 'unverified'
    return dict(status=status, violating_nets=nets, violating_pins=pins)


def electrical_checks(metrics, raw):
    checks = {}
    for check in ('max_slew', 'max_cap', 'max_fanout'):
        key = 'timing__drv__'+check
        # Older normalized metrics can omit a measured fanout count.
        count = _violation_count(raw.get('finish__'+key) if check == 'max_fanout' else metrics.get(key))
        limit = raw.get('finish__'+key+'_limit')
        if type(limit) not in (int, float) or not math.isfinite(limit):
            limit = None
        if count is None:
            status = 'unverified'
        elif count > 0:
            status = 'violations'
        elif check == 'max_fanout' and limit == 0:
            status = 'not_applicable'
        elif check == 'max_fanout' and (limit is None or limit < 0):
            status = 'unverified'
        else:
            status = 'passed'
        checks[check] = dict(status=status, count=count, limit=limit)
    return checks
