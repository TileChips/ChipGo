"""Execute an administrator-registered stage adapter using frozen file handoffs."""

import hashlib
import json
import math
import os
import re
import threading
from contextlib import contextmanager
import sys
import time
from pathlib import Path
from uuid import uuid4

from tool_runtime import command, copy_verified, manifest_path, read, save, sha
from flow_contract import STAGES
from adapter_review import RegisteredReview
from file_lock import exclusive_lock
from adapter_evidence import diagnose, routed_geometry, drc_coverage
import adapter_tool
import signoff_protocol

CHECKS = ('setup', 'hold', 'electrical', 'antenna', 'drc', 'lvs')


def artifact(root, relative, *, allow_empty=False):
    p = Path(relative)
    if p.is_absolute() or '..' in p.parts:
        raise ValueError('Invalid adapter artifact path: ' + str(relative))
    file = (root / p).resolve(strict=True)
    if (
        not file.is_relative_to(root.resolve())
        or not file.is_file()
        or (not allow_empty and not file.stat().st_size)
    ):
        raise ValueError('Missing adapter artifact: ' + str(relative))
    return file


def checkpoint_handoff(work, relative):
    if not isinstance(relative, str) or not relative.startswith('steps/'):
        raise ValueError('Invalid checkpoint handoff path: ' + str(relative))
    return artifact(manifest_path(work, 'steps'), relative.removeprefix('steps/'))


def check_evidence(name, measurement, work, directory, corners):
    """Distinguish a measured violation from missing or unauthenticated data."""
    if not isinstance(measurement, dict):
        return dict(accepted=None, reason='missing measurement')
    try:
        source = artifact(directory, measurement['report'])
        if sha(source) != measurement.get('sha256'):
            raise ValueError('report hash mismatch')
    except (ValueError, TypeError, KeyError, OSError) as error:
        return dict(accepted=None, reason=str(error))
    row = {**measurement, 'report': source.relative_to(work).as_posix()}
    if name in ('setup', 'hold'):
        slacks = measurement.get('slackNs')
        if not isinstance(slacks, dict) or any(
            type(slacks.get(c)) not in (int, float) or not math.isfinite(slacks[c]) for c in corners
        ):
            return dict(row, accepted=None, reason='missing slack at a required corner')
        compliant = all(slacks[c] >= 0 for c in corners)
    else:
        count = measurement.get('violations')
        if type(count) is not int or count < 0:
            return dict(row, accepted=None, reason='missing violation count')
        compliant = count == 0
    if type(measurement.get('passed')) is not bool:
        return dict(row, accepted=None, reason='missing checker conclusion')
    return dict(row, accepted=compliant and measurement['passed'], reason='independent check')


class ProbeFailure(ValueError):
    def __init__(self, message, details):
        super().__init__(message)
        self.details = details


class ScriptFlow(RegisteredReview):
    def __init__(self, profile):
        self.profile = profile
        self.active = threading.Event()

    @contextmanager
    def execution(self, job):
        prior = os.environ.get('EDA_CANCEL_FILE')
        os.environ['EDA_CANCEL_FILE'] = str(job / 'script-cancel')
        self.active.set()
        try:
            yield
        finally:
            self.active.clear()
            if prior is None:
                os.environ.pop('EDA_CANCEL_FILE', None)
            else:
                os.environ['EDA_CANCEL_FILE'] = prior

    def argv(self, spec, key, directory, stem='adapter-script'):
        argv = [sys.executable if arg == '{python}' else arg for arg in spec[key]]
        if spec.get('remoteScript'):
            script=Path(spec['remoteScript']).resolve(strict=True)
            if not script.is_absolute() or sha(script)!=spec['scriptSha256']:
                raise ValueError('Frozen remote script changed: '+str(script))
            return [str(script) if arg=='{script}' else arg for arg in argv]
        if '{script}' not in argv:
            return argv
        script = directory / (stem + Path(spec['script']).suffix)
        script.write_bytes(spec['scriptContent'].encode('utf8'))
        if argv[0] == '{script}' and os.name != 'nt':
            script.chmod(0o700)
        return [str(script) if arg == '{script}' else arg for arg in argv]

    def probe(self, adapter, directory, timeout, key='preflight'):
        spec = self.profile['adapters'][adapter]
        log = directory / (adapter + '-' + key + '.log')
        result = command(
            self.argv(spec, key, directory),
            log,
            min(timeout, spec.get('licenseTimeoutSeconds', 60) if key == 'licenseProbe' else 60),
            cwd=directory,
            cores=spec.get('cores', 1),
        )
        output = log.read_text(encoding='utf-8', errors='replace')
        category = None
        if result['returncode'] == 124:
            category = 'probe_timeout'
        elif re.search(
            r'(?:license checkout failed|unable to checkout.*licen[sc]e|licen[sc]ing error)',
            output,
            re.I,
        ):
            category = 'license_unavailable'
        elif result['returncode']:
            category = result.get('failure_category') or 'probe_command_failed'
        elif key == 'preflight' and not re.search(
            r'(?<![\w.])' + re.escape(spec['version']) + r'(?![\w.])', output
        ):
            category = 'tool_version_mismatch'
        save(directory / (adapter + '-' + key + '.json'), {**result, 'failure_category': category})
        if category:
            details = {
                'adapter': adapter,
                'category': category,
                'elapsedSeconds': result.get('seconds'),
                'exitCode': result['returncode'],
                'log': str(log),
                'sha256': sha(log),
                'tail': output[-1600:],
            }
            raise ProbeFailure(
                f'{adapter}: {key} {category} (exit {result["returncode"]}, {result.get("seconds")}s, {log})',
                details,
            )
        return spec['version']

    def preflight(self, job, timeout):
        # The directory belongs to the execution account on this host. File metadata
        # invalidates cached pins as soon as the site updates a library or wrapper.
        paths = list(self.profile['technology'].get('files', {}).values())
        paths.extend(a['remoteScript'] for a in self.profile['adapters'].values() if a.get('remoteScript'))
        stamps = []
        for filename in paths:
            stat = Path(filename).stat()
            stamps.append((filename, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns))
        license_environment = {name: value for name, value in os.environ.items() if 'LICEN' in name.upper()}
        key = hashlib.sha256(
            json.dumps(
                [self.profile, stamps, os.environ.get('PATH'), license_environment],
                sort_keys=True,
            ).encode()
        ).hexdigest()
        cache = Path(os.environ.get('CHIPGO_PROBE_CACHE', Path.home() / '.cache/chipgo/preflight')) / key
        cache.mkdir(mode=0o700, parents=True, exist_ok=True)
        receipt = cache / 'receipt.json'
        with exclusive_lock(cache / 'probe.lock'):
            row = read(receipt) if receipt.exists() else {}
            if row.get('expires', 0) <= time.time():
                try:
                    identity = self._preflight(cache, timeout)
                    row = {'expires': time.time() + 120, 'identity': identity}
                except (ValueError, OSError) as error:
                    row = {
                        'expires': time.time() + 30,
                        'error': str(error),
                        'probe': getattr(error.__cause__ or error, 'details', None),
                    }
                immutable = cache / ('result-' + uuid4().hex + '.json')
                row['sharedReceipt'] = str(immutable)
                save(immutable, row)
                save(receipt, row)
            save(
                job / 'admission-probe.json', {**row, 'sharedReceipt': row.get('sharedReceipt', str(receipt))}
            )
            if 'error' in row:
                raise ValueError(f'{row["error"]} (retryAfterEpoch={row["expires"]:.3f})')
            return row['identity']

    def _preflight(self, job, timeout):
        deadline = time.monotonic() + timeout
        versions = {}
        run_dir = job / 'preflight' / uuid4().hex
        probes = {}
        for name, spec in self.profile['adapters'].items():
            signature = json.dumps(
                [
                    spec['preflight'],
                    spec['version'],
                    spec.get('scriptContent'),
                    spec.get('remoteScript'),
                    spec.get('scriptSha256'),
                ],
                sort_keys=True,
            )
            if signature in probes:
                versions[name] = probes[signature]
                continue
            directory = run_dir / name
            directory.mkdir(parents=True)
            try:
                versions[name] = probes[signature] = self.probe(name, directory, max(0, deadline - time.monotonic()))
            except (OSError, ValueError) as error:
                stages = [stage for stage, names in self.profile['stages'].items() if name in names]
                if name == self.profile['verifier']:
                    stages.append('verify')
                raise ValueError(f"{', '.join(stages)}: {error}") from error
        files = {}
        for role, file in self.profile['technology'].get('files', {}).items():
            path = Path(file)
            if not path.is_absolute() or not path.is_file():
                raise ValueError('Missing technology file: ' + role)
            files[role] = sha(path)
            expected = self.profile['technology'].get('sha256', {}).get(role)
            if expected and expected != files[role]:
                raise ValueError('Technology hash mismatch: ' + role)
        return dict(
            profile=self.profile['digest'],
            technology=self.profile['technology'],
            versions=versions,
            files=files,
        )

    def invoke(self, engine, stage, adapter, index, handoffs, deadline, probe_parameters=None):
        spec = self.profile['adapters'][adapter]
        directory = engine.work / 'steps' / stage / (str(index) + '-' + adapter)
        directory.mkdir(parents=True, exist_ok=False)
        from task_cost import effective_budget

        budget = effective_budget(spec.get('cores', 1), max(0, deadline - time.monotonic()))
        if budget['effectiveSeconds'] < spec.get('minimumSeconds', 0):
            return {
                'adapter': adapter,
                'stage': stage,
                'returncode': 125,
                'failure_category': 'task_cost_budget_exhausted',
                'budget': budget,
            }, {}
        identity = read(engine.job / 'manifest.json')['tool_identity']
        for role, digest in identity.get('files', {}).items():
            if sha(Path(self.profile['technology']['files'][role])) != digest:
                raise ValueError('Technology changed: ' + role)
        inputs = {}
        for role, fmt in spec['inputs'].items():
            row = handoffs.get(role)
            if not row or row['format'] != fmt or sha(artifact(engine.work, row['path'])) != row['sha256']:
                raise ValueError('Missing or changed handoff: ' + role)
            inputs[role] = {**row, 'absolutePath': str(engine.work / row['path'])}
        for file, digest in read(engine.work / 'input-lock.json').items():
            if sha(artifact(engine.work / 'input', file, allow_empty=True)) != digest:
                raise ValueError('Frozen input changed: ' + file)
        probing = stage == 'route_probe'
        binding = {} if probing else spec.get('binding', {})
        memory_inputs = {}
        for relative, role in spec.get('memoryImages', {}).items():
            image = artifact(engine.work / 'input', relative)
            digest = sha(image)
            if digest != identity['files'].get(role):
                raise ValueError('ROM input differs from synthesis snapshot: ' + relative)
            memory_inputs[relative] = {'sha256': digest, 'synthesisRole': role}
        if memory_inputs:
            save(directory / 'memory-inputs.json', memory_inputs)
        request = directory / 'request.json'
        config = read(engine.work / 'input/config.json')
        save(
            request,
            dict(
                stage=stage,
                adapter=adapter,
                version=spec['version'],
                inputDir=str(engine.work / 'input'),
                inputManifest=str(engine.work / 'input-lock.json'),
                inputs=inputs,
                artifactHashes={r: v['sha256'] for r, v in handoffs.items()},
                parameters=probe_parameters if probing else config.get('adapterParameters', {}).get(adapter, {}),
                **({'repairActions': config.get('adapterEcos', {}).get(adapter, [])} if spec.get('repairActions') else {}),
                technology=self.profile['technology'],
                outputDir=str(directory),
                outputs={} if probing else spec['outputs'],
                **adapter_tool.request_files(binding),
            ),
        )
        self.probe(adapter, directory, max(0, deadline - time.monotonic()), 'licenseProbe' if spec.get('licenseProbe') else 'preflight')
        # Route probes retain their separate JSON request protocol.
        argv = self.argv(spec, 'probeCommand' if probing else 'command', directory)
        execution = command(
            [*argv, str(request)] if probing else adapter_tool.stage_command(spec, argv, request),
            directory / 'tool.log',
            max(0, deadline - time.monotonic()),
            cwd=directory,
            cores=spec.get('cores', 1),
        )
        execution.update(
            stage=stage,
            adapter=adapter,
            budget=budget,
            version=spec['version'],
            log=(directory / 'tool.log').relative_to(engine.job).as_posix(),
        )
        diagnostic = diagnose(engine.work, directory, spec, stage)
        execution['diagnostic'] = diagnostic
        execution['wrapperExitCode'] = execution['returncode']
        execution['vendorExitCode'] = diagnostic.get('vendorExitCode')
        if (
            execution.get('failure_category') == 'task_cost_budget_exhausted'
            or execution['returncode'] == 124
        ):
            execution['terminationLimit'] = budget['limitingConstraint']
        if diagnostic['observations']:
            first = diagnostic['observations'][0]
            execution.update(
                returncode=execution['returncode'] or 1,
                failure_category=execution.get('failure_category') or first.get('category', 'vendor_error'),
                error=first['text'],
            )
        elif execution['returncode'] and diagnostic['wrapperFailure']:
            execution['error'] = diagnostic['wrapperFailure']['text']
            if not execution.get('failure_category'):
                execution['failure_category'] = 'adapter_evidence'
        save(directory / 'execution.json', execution)
        if execution['returncode']:
            return execution, {}
        if binding.get('postprocess'):
            log = directory / 'postprocess.log'
            converter = self.argv(binding['postprocess'], 'command', directory, 'postprocess-script')
            conversion = command([*converter, str(request)], log, max(0, deadline - time.monotonic()),
                                 cwd=directory, cores=spec.get('cores', 1))
            execution['postprocess'] = dict(returncode=conversion['returncode'], seconds=conversion['seconds'],
                                           path=log.relative_to(engine.work).as_posix(), sha256=sha(log))
            execution['seconds'] += conversion['seconds']
            if conversion['returncode']:
                execution.update(returncode=conversion['returncode'],
                                 failure_category=conversion.get('failure_category') or 'adapter_evidence',
                                 error='Adapter post-processing failed. See postprocess.log')
                save(directory / 'execution.json', execution)
                return execution, {}
        report = adapter_tool.stage_report(binding, directory, artifact)
        updates = {}
        for role, fmt in ({} if probing else spec['outputs']).items():
            file = artifact(directory, report['artifacts'][role])
            updates[role] = dict(
                stage=stage,
                adapter=adapter,
                format=fmt,
                bytes=file.stat().st_size,
                path=file.relative_to(engine.work).as_posix(),
                sha256=sha(file),
            )
        if stage == 'route':
            for row in updates.values():
                if row['format'].lower() == 'def' or row['path'].lower().endswith('.def'):
                    geometry = routed_geometry(artifact(engine.work, row['path']))
                    diagnostic['routing']['geometry'] = {**geometry, 'path': row['path']}
                    if geometry['designStageProperty'] == 'postcts' and geometry['netsWithGeometry']:
                        diagnostic['routing']['conflict'] = (
                            'Stage property conflicts with routing geometry. Check connectivity against the delivered netlist.'
                        )
                    break
        metrics = []
        for metric in report.get('metrics', []):
            if (
                not isinstance(metric, dict)
                or not isinstance(metric.get('key'), str)
                or type(metric.get('value')) not in (float, int)
                or not math.isfinite(metric['value'])
                or not metric.get('unit')
            ):
                raise ValueError('Invalid stage measurement')
            evidence = artifact(directory, metric['report'])
            metrics.append(
                {
                    **metric,
                    'adapter': adapter,
                    'sha256': sha(evidence),
                    'report': evidence.relative_to(engine.work).as_posix(),
                }
            )
        observations = list(adapter_tool.observation_reports(binding, directory, engine.work, artifact))
        if observations:
            execution['observationReports'] = observations
        if binding.get('layout'):
            # Optional visualization cannot grant or invalidate physical acceptance.
            try:
                execution['layoutView'] = adapter_tool.layout_view(binding['layout'], directory, engine.work, artifact)
            except (OSError, ValueError, TypeError, KeyError, OverflowError, RecursionError) as error:
                execution['layoutWarning'] = str(error)[:512]
        execution.update(
            metrics=metrics,
            artifacts=updates,
            report=(directory / 'result.json').relative_to(engine.work).as_posix(),
        )
        save(directory / 'execution.json', execution)
        return execution, report

    @staticmethod
    def validate_attempt(base, changes, input_dir):
        if not set(changes) <= {'adapterParameters', 'adapterEcos'}:
            raise ValueError('Unexpected adapter configuration change')

    @staticmethod
    def prepare_attempt(target, config):
        return {key: config[key] for key in ('adapterParameters', 'adapterEcos') if key in config}

    @staticmethod
    def repair(bridge, action, args, supervised):
        from registered_control import repair
        return repair(bridge, action, args, supervised)

    @staticmethod
    def checkpoint_options(engine, changes=None):
        return {'sealed': [stage for stage in STAGES if (engine.work/'checkpoints'/(stage+'.json')).is_file()]}

    @staticmethod
    def repair_observation(engine):
        failed = next((stage for stage in STAGES if (engine.work/(stage+'-execution.json')).is_file()
                       and stage not in STAGES[:engine.physical_stage_index]), None)
        if failed:
            receipt = read(engine.work/(failed+'-execution.json'))
            if receipt.get('passed') is False:
                return dict(stage=failed, diagnostic=receipt.get('diagnostic'),
                            category=receipt.get('failure_category'))
        return None

    def stage_deadline(self, engine, name):
        return time.monotonic() + engine.timeout

    def run_stage(self, engine, name):
        handoffs = read(engine.work / 'handoffs.json') if (engine.work / 'handoffs.json').exists() else {}
        steps = []
        deadline = self.stage_deadline(engine, name)
        adapters = self.profile['stages'][name]
        progress = engine.work / (name + '-progress.json')
        save(progress, dict(completed=0, total=len(adapters)))
        for index, adapter in enumerate(adapters):
            try:
                with self.execution(engine.job):
                    receipt, _ = self.invoke(engine, name, adapter, index, handoffs, deadline)
            except (OSError, ValueError, TypeError, KeyError) as error:
                directory = engine.work / 'steps' / name / (str(index) + '-' + adapter)
                diagnostic = (
                    diagnose(engine.work, directory, self.profile['adapters'][adapter], name)
                    if directory.is_dir()
                    else None
                )
                category = next(
                    (
                        label
                        for label in (
                            'license_unavailable',
                            'probe_timeout',
                            'tool_version_mismatch',
                            'probe_command_failed',
                        )
                        if label in str(error)
                    ),
                    'adapter_evidence',
                )
                receipt = dict(
                    returncode=1,
                    adapter=adapter,
                    stage=name,
                    error=str(error),
                    diagnostic=diagnostic,
                    failure_category=category,
                )
            steps.append(receipt)
            if receipt['returncode']:
                break
            handoffs.update(receipt['artifacts'])
            save(progress, dict(completed=index + 1, total=len(adapters)))
        failed = steps[-1]['returncode'] != 0
        result = dict(
            stage=name,
            steps=steps,
            passed=not failed,
            returncode=steps[-1]['returncode'],
            handoffs=handoffs,
            artifacts=handoffs,
            metrics=[m for step in steps for m in step.get('metrics', [])],
            flowProfile=self.profile['id'],
        )
        if failed:
            result.update(
                diagnostic=steps[-1].get('diagnostic'),
                budget=steps[-1].get('budget'),
                failure_category=steps[-1].get('failure_category', 'adapter_failed'),
                error=steps[-1].get('error', steps[-1].get('log')),
            )
        return result

    def publish(self, engine, stage, status, result):
        if status == 'failed':
            return
        files = {}
        for path in (engine.work / 'steps' / stage).rglob('*'):
            if path.is_file():
                relative = path.relative_to(engine.work).as_posix()
                files[relative] = sha(manifest_path(engine.work, relative))
        save(engine.work / 'handoffs.json', result['artifacts'])
        save(
            engine.work / 'checkpoints' / (stage + '.json'),
            dict(
                schema=2,
                stage=stage,
                completed=engine.physical_stage_index,
                toolIdentity=read(engine.job / 'manifest.json')['tool_identity'],
                inputLock=sha(engine.work / 'input-lock.json'),
                artifacts=result['artifacts'],
                files=files,
                completedReceipts={
                    s: sha(engine.work / (s + '-execution.json'))
                    for s in STAGES[: engine.physical_stage_index]
                },
            ),
        )

    @staticmethod
    def design_inputs(hashes):
        metadata = {'task-requirements.json'}
        return {key: value for key, value in hashes.items() if key not in metadata}

    @staticmethod
    def design_contract(manifest):
        # Changing only the orchestration profile permits a common upstream
        # prefix. All physical, timing, source and execution requirements count.
        task = dict(manifest.get('task') or {})
        for field in ('version', 'changedRequirements', 'requirementHash'):
            task.pop(field, None)
        requirements = dict(task.get('requirements') or {})
        definition = dict(requirements.get('definition') or {})
        for field in ('reason', 'flowProfile', 'flowDigest'):
            definition.pop(field, None)
        return {**task, 'requirements': {**requirements, 'definition': definition}}

    def compatible(self, previous, current, stage):
        if self.design_contract(previous) != self.design_contract(current):
            return False
        old = previous.get('flowProfile') or {}
        if (
            old.get('testOnly') != self.profile['testOnly']
            or old.get('technology') != self.profile['technology']
            or old.get('runtime') != self.profile['runtime']
        ):
            return False
        if previous['tool_identity'].get('files') != current['tool_identity'].get('files'):
            return False
        for key in STAGES[: STAGES.index(stage) + 1]:
            names = self.profile['stages'][key]
            if old.get('stages', {}).get(key) != names:
                return False
            if any(old['adapters'].get(n) != self.profile['adapters'][n] for n in names):
                return False
        return True

    def route_probe_adapter(self):
        adapter = self.profile['stages']['route'][0]
        return adapter if self.profile['adapters'][adapter].get('probeCommand') else None

    def repair_parameters(self):
        return {
            key: {**rule, 'stage': stage, 'adapter': adapter}
            for stage, names in self.profile['stages'].items()
            for adapter in names
            for key, rule in self.profile['adapters'][adapter].get('repairParameters', {}).items()
        }

    def repair_actions(self):
        return {
            key: {**rule, 'stage': stage, 'adapter': adapter}
            for stage, names in self.profile['stages'].items()
            for adapter in names
            for key, rule in self.profile['adapters'][adapter].get('repairActions', {}).items()
        }

    def plan_repair(self, engine, changes):
        return self.parameter_patch(engine.config, changes)

    def parameter_patch(self, config, changes):
        rules = self.repair_parameters()
        values = {key: dict(row) for key, row in config.get('adapterParameters', {}).items()}
        boundary = len(STAGES)
        for key, value in changes.items():
            rule = rules.get(key)
            if (
                not rule
                or type(value) not in (float, int)
                or not math.isfinite(value)
                or not rule['min'] <= value <= rule['max']
            ):
                raise ValueError('Unsupported adapter parameter or value: ' + key)
            if rule['type'] == 'integer' and type(value) is not int:
                raise ValueError('Expected integer: ' + key)
            values.setdefault(rule['adapter'], {})[key] = value
            boundary = min(boundary, STAGES.index(rule['stage']))
        return values, STAGES[:boundary]

    def optimization_patch(self, source, base, changes, checkpoint, verdict):
        if not isinstance(changes, dict) or not changes or len(changes) > 40:
            raise ValueError('Supply registered adapter parameter changes')
        values, prefix = self.parameter_patch(base, changes)
        if checkpoint and checkpoint['checkpoint_stage'] not in prefix:
            raise ValueError('Checkpoint is downstream of the changed adapter')
        task = read(source/'input/task-requirements.json')
        locks = task.get('executionPolicy', {}).get('physical_locks', {})
        physical = task.get('requirements', {}).get('definition', {}).get('physical') or {}
        rules = self.repair_parameters()
        for key,value in changes.items():
            if key in locks or (key == 'DIE_AREA' and physical.get('die_area_um')):
                raise ValueError('USER_PHYSICAL_LOCK: '+key)
            if base.get('adapterParameters', {}).get(rules[key]['adapter'], {}).get(key) == value:
                raise ValueError('Unchanged adapter parameter: '+key)
        if verdict.get('passed') is True:
            if (verdict.get('result_status') != 'PASS' or verdict.get('test_only')
                    or verdict.get('flowProfile') != self.profile['id']
                    or verdict.get('verifier') != self.profile['verifier']
                    or verdict.get('verifier_exit') != 0 or not verdict.get('acceptance_id')
                    or sha(artifact(source,verdict['verification_receipt'])) != verdict['verification_sha256']):
                raise ValueError('Invalid independent verification receipt')
            for row in verdict['artifacts'].values():
                if sha(artifact(source,row['path'])) != row['sha256']:
                    raise ValueError('Changed adapter delivery')
            for key in ('setup','hold','electrical','antenna','drc','lvs'):
                row = verdict['checks'][key]
                if row.get('accepted') is not True or sha(artifact(source,row['report'])) != row['sha256']:
                    raise ValueError('Invalid independent check: '+key)
        return {'adapterParameters': values}

    def validate_checkpoint(self, prior, rows):
        for row in rows.values():
            self.checkpoint_artifact(prior, row)

    def checkpoint_artifact(self, prior, row):
        if sha(checkpoint_handoff(prior, row['path'])) != row['sha256']:
            raise ValueError('Handoff artifact changed')

    def restore(self, engine, target, selection, source_job):
        stage = selection['checkpoint_stage']
        ordinal = selection['baseline_attempt']
        if stage not in STAGES or type(ordinal) is not int or ordinal < 1:
            raise ValueError('Invalid checkpoint identity')
        source_job = source_job or engine.job
        prior = manifest_path(source_job, 'attempt-%02d' % ordinal)
        file = manifest_path(prior, 'checkpoints/' + stage + '.json')
        sealed = read(file)
        previous = read(source_job / 'manifest.json')
        if not self.compatible(previous, read(engine.job / 'manifest.json'), stage):
            raise ValueError('Checkpoint producer or technology changed')
        if (
            sealed['stage'] != stage
            or sealed['inputLock'] != sha(prior / 'input-lock.json')
            or sealed['toolIdentity'] != previous['tool_identity']
        ):
            raise ValueError('Checkpoint identity changed')
        target_inputs = self.design_inputs(read(target / 'input-lock.json'))
        previous_inputs = self.design_inputs(read(prior / 'input-lock.json'))
        if target_inputs != previous_inputs:
            before = read(prior / 'input/config.json')
            after = read(target / 'input/config.json')
            before_parameters = before.pop('adapterParameters', {})
            after_parameters = after.pop('adapterParameters', {})
            before_actions = before.pop('adapterEcos', {})
            after_actions = after.pop('adapterEcos', {})
            target_inputs.pop('config.json', None)
            previous_inputs.pop('config.json', None)
            prefix_names = [a for s in STAGES[: STAGES.index(stage) + 1] for a in self.profile['stages'][s]]
            if (
                before != after
                or target_inputs != previous_inputs
                or any(before_parameters.get(a) != after_parameters.get(a) for a in prefix_names)
                or any(before_actions.get(a) != after_actions.get(a) for a in prefix_names)
            ):
                raise ValueError('Checkpoint design inputs changed')
        prefix = STAGES[: STAGES.index(stage) + 1]
        if set(sealed['completedReceipts']) != set(prefix) or sealed['completed'] != len(prefix):
            raise ValueError('Checkpoint receipt list is incomplete')
        self.validate_checkpoint(prior, sealed['artifacts'])
        for phase, digest in sealed['completedReceipts'].items():
            filename = phase + '-execution.json'
            copy_verified(artifact(prior, filename), target / filename, digest)
        for phase in prefix:
            record = read(manifest_path(prior, 'checkpoints/' + phase + '.json'))
            if (record['stage'] != phase or record['completed'] != STAGES.index(phase) + 1
                    or record['inputLock'] != sealed['inputLock'] or record['toolIdentity'] != sealed['toolIdentity']):
                raise ValueError('Checkpoint identity changed')
            directory = 'steps/' + phase + '/'
            (target / 'steps' / phase).mkdir(parents=True)
            for relative, digest in record['files'].items():
                if not relative.startswith(directory):
                    raise ValueError('Checkpoint file outside stage: ' + relative)
                copy_verified(manifest_path(prior, relative), manifest_path(target, relative), digest)
            dest = target / 'checkpoints' / (phase + '.json')
            save(
                dest,
                {
                    **record,
                    'inputLock': sha(target / 'input-lock.json'),
                    'toolIdentity': read(engine.job / 'manifest.json')['tool_identity'],
                },
            )
        save(target / 'handoffs.json', sealed['artifacts'])
        reuse = dict(
            reused_at_ms=time.time_ns() // 1_000_000,
            source_attempt=selection['baseline_attempt'],
            source_run=source_job.name,
            stage=stage,
            completed=STAGES.index(stage) + 1,
            manifest_sha256=sha(file),
        )
        save(target / 'checkpoint-reuse.json', reuse)
        return reuse

    def local_delivery(self, engine, handoffs):
        for role, row in handoffs.items():
            if sha(artifact(engine.work, row['path'])) != row['sha256']:
                raise ValueError('Verified artifact changed: ' + role)
        return handoffs

    def verify(self, engine):
        handoffs = {}
        receipt = {}
        checks = {}
        coverage = {}
        observations = []
        checker = self.profile['verifier']
        portable = self.profile['adapters'][checker].get('signoffEvidence') == 1
        failures = []
        try:
            handoffs = read(engine.work / 'handoffs.json')
            delivery = read(engine.work / 'signoff-execution.json')
            required = {'layout', 'netlist', 'constraints', 'parasitics'}
            if (
                not isinstance(handoffs, dict)
                or not required.issubset(handoffs)
                or delivery.get('passed') is not True
                or handoffs != delivery.get('handoffs')
            ):
                raise ValueError('Incomplete or changed signoff delivery')
            with self.execution(engine.job):
                receipt, report = self.invoke(
                    engine, 'verify', checker, str(uuid4()), handoffs, time.monotonic() + engine.timeout
                )
            if receipt['returncode']:
                raise ValueError(
                    f'{checker}: independent check exited {receipt["returncode"]} ({receipt.get("log")})'
                )
            # Bind each independent report to the complete frozen delivery set.
            hashes = {role: row['sha256'] for role, row in handoffs.items()}
            if report.get('artifactHashes') != hashes:
                raise ValueError('Independent report identifies different artifacts')
            handoffs = self.local_delivery(engine, handoffs)
            for file, digest in read(engine.work / 'input-lock.json').items():
                if sha(artifact(engine.work / 'input', file, allow_empty=True)) != digest:
                    raise ValueError('Frozen input changed during verification: ' + file)
            contract = read(engine.work / 'input/task-requirements.json')
            requirements = contract.get('requirements') or contract
            definition = requirements.get('definition') or requirements
            config = read(engine.work / 'input/config.json')
            design = report.get('verifiedDesign') or {}
            pins = {
                'top': config['DESIGN_NAME'],
                'clock': config['CLOCK_PORT'],
                'periodNs': config['CLOCK_PERIOD'],
            }
            if not isinstance(design, dict) or any(design.get(key) != value for key, value in pins.items()):
                raise ValueError('Verified design or clock does not match the contract')
            if report.get('inputManifestSha256') != sha(engine.work / 'input-lock.json') or design.get(
                'sdc'
            ) != requirements.get('sdc'):
                raise ValueError('Verified input or SDC identity differs')
            measurements = report.get('checks')
            if not isinstance(measurements, dict):
                raise ValueError('Independent checks missing')
            for check in CHECKS:
                row = check_evidence(
                    check,
                    measurements.get(check),
                    engine.work,
                    (engine.work / receipt['report']).parent,
                    self.profile['technology']['corners'],
                )
                checks[check] = row
                if row['accepted'] is not True:
                    failures.append(check + ': ' + row['reason'])
            if portable:
                directory = (engine.work / receipt['report']).parent
                verified_sources = {}

                def verified_source(relative, digest):
                    key = (relative, digest)
                    if key not in verified_sources:
                        source = artifact(directory, relative)
                        if sha(source) != digest:
                            raise ValueError('Signoff observation source hash changed: ' + relative)
                        verified_sources[key] = source.relative_to(engine.work).as_posix()
                    return verified_sources[key]

                coverage = signoff_protocol.coverage(report, checks)
                observations = signoff_protocol.observations(report, verified_source, self.profile['technology']['corners'])
            interface = (definition.get('benchmark') or {}).get('boundary', {}).get('ports')
            if interface:
                expected = {p['name']: [p['direction'], p['width']] for p in interface}
                if design.get('ports') != expected:
                    failures.append('design interface')
            ceiling = (definition.get('limits') or {}).get('max_area')
            boundary = (definition.get('physical') or {}).get('die_area_um')
            if boundary and report.get('dieAreaUm') != boundary:
                failures.append('die_area_um')
            if ceiling is not None and not (
                type(report.get('areaUm2')) in (float, int) and 0 < report['areaUm2'] <= ceiling
            ):
                failures.append('area')
        except (OSError, ValueError, TypeError, KeyError) as error:
            failures.append(str(error))
        if not portable and all(checks.get(k, {}).get('sha256') for k in ('drc', 'antenna')):
            try:
                coverage = drc_coverage(engine.work, checks)
            except (ValueError, OSError) as error:
                failures.append('DRC coverage evidence: ' + str(error))
        test = self.profile['testOnly']
        passed = not failures and not test
        report_path = receipt.get('report')

        def conclusion(*names):
            observed = [checks.get(name, {}).get('accepted') for name in names]
            if test:
                return None
            if False in observed:
                return False
            return True if all(value is True for value in observed) else None

        result = dict(
            acceptance_schema=2,
            acceptance_id=str(uuid4()),
            passed=passed,
            electrical_pass=conclusion('electrical'),
            timing_pass=conclusion('setup', 'hold'),
            rtl2gds_complete=passed,
            result_status='TEST_ONLY' if test and not failures else 'PASS' if passed else 'FAIL',
            verification_policy='physical-signoff',
            physical_pass=conclusion('electrical', 'antenna', 'drc', 'lvs'),
            lvs_pass=conclusion('lvs'),
            failures=failures,
            artifacts={role:row for role,row in handoffs.items() if not row.get('remoteOnly')},
            checks=checks,
            checkCoverage=coverage,
            verification_receipt=report_path,
            verification_sha256=sha(engine.work / report_path)
            if report_path and (engine.work / report_path).is_file()
            else None,
            verification_seconds=receipt.get('seconds'),
            test_only=test,
            verifier=checker,
            problems=failures,
            verifier_exit=0 if passed else 1,
            flowProfile=self.profile['id'],
            **({'evidenceSchema': 1, 'observations': observations} if portable else {}),
        )
        save(engine.work / 'verdict.json', result)
        return result


def script_adapter(profile):
    if profile.get('runtime') == 'ssh':
        from ssh_flow import SSHFlow
        return SSHFlow(profile)
    return ScriptFlow(profile)


if __name__ == '__main__':
    if len(sys.argv) == 5 and sys.argv[1] == '--checkpoints':
        job = Path(sys.argv[2]).resolve(strict=True)
        manifest = read(job / 'manifest.json')
        adapter = script_adapter(manifest['flowProfile'])
        attempt = job / f'attempt-{int(sys.argv[3]):02d}'
        selected = sys.argv[4]
        candidates = list(reversed(STAGES[: STAGES.index(selected) + 1]))
        outcomes = {}
        from tempfile import TemporaryDirectory

        with TemporaryDirectory(prefix='checkpoint-inspection-') as temp:
            inspected = adapter.preflight(Path(temp), 90)
        for field in ('versions', 'files', 'technology'):
            if inspected.get(field) != manifest['tool_identity'].get(field):
                print(
                    json.dumps(
                        {
                            'latest': None,
                            'invalid': {selected: 'Changed checkpoint producer or technology: ' + field},
                        }
                    )
                )
                raise SystemExit(0)
        for stage in candidates:
            receipt = attempt / 'checkpoints' / (stage + '.json')
            if not receipt.exists():
                continue
            try:
                sealed = read(receipt)
                if sealed['toolIdentity'] != manifest['tool_identity'] or sealed['inputLock'] != sha(
                    attempt / 'input-lock.json'
                ):
                    raise ValueError('Checkpoint identity changed')
                for phase, digest in sealed['completedReceipts'].items():
                    if sha(artifact(attempt, phase + '-execution.json')) != digest:
                        raise ValueError('Stage receipt changed: ' + phase)
                adapter.validate_checkpoint(attempt, sealed['artifacts'])
                print(json.dumps({'latest': stage, 'invalid': outcomes}))
                break
            except (FileNotFoundError, ValueError) as error:
                outcomes[stage] = str(error)
        else:
            print(json.dumps({'latest': None, 'invalid': outcomes}))
        raise SystemExit(0)
    if len(sys.argv) != 3 or sys.argv[1] != '--preflight':
        raise SystemExit('Expected --preflight <frozen-profile.json>')
    profile_file = Path(sys.argv[2]).resolve(strict=True)
    try:
        identity = script_adapter(read(profile_file)).preflight(profile_file.parent, 90)
        save(profile_file.parent / 'identity.json', identity)
    except (OSError, TypeError, KeyError, ValueError) as error:
        raise SystemExit(str(error))
