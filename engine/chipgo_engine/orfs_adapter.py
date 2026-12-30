"""ORFS implementation and evidence hooks for the physical flow coordinator."""

import sys
import time

from common import read, save, sha, PINS, PLATFORM, LIBRARY, TECHNOLOGY, PDK, IMAGE, HERE, command
from flow_contract import STAGES, stages
from orfs_review import timing_corners
import orfs_review
import orfs_control
from repair_policy import validate_changes
import verification_admission as admission_checks
from physical_checks import CLEANUP_SECONDS, LEGACY_OUTER_SECONDS, signoff_budget
from verification_progress import inherited_deadline
from acceptance import publish_acceptance, record_acceptance
from controller_runtime import effective_timeout
import stage_artifacts
import checkpoints
import orfs_flow as orfs
from pdn_connectivity import power_diagnostic
from orfs_worker import local_worker


def builtin_admission(config, input_dir):
    if 'DRC_CELL_REPLACEMENTS' in config:
        raise ValueError('DRC_CELL_REPLACEMENTS needs a reviewed failure and a sealed checkpoint')
    orfs.config_text(config, input_dir)
    controller = [*HERE.glob('*.py'), *HERE.glob('optimization/*.py'), *HERE.glob('verification/*.py'),
                  HERE/'simulation-protocol.json', HERE/'implementation-parameters.json', HERE/'flow-stages.json',
                  HERE/'flow-providers.json', HERE/'cts_repair_budget.tcl', HERE/'port_antenna_repair.tcl',
                  HERE/'pdn_connectivity.tcl', HERE/'floorplan_constraints.tcl',
                  HERE/'synth_netlist_compat.tcl']
    return IMAGE, PINS, controller


def check_toolchain(expected):
    if orfs.check_image() != expected:
        raise RuntimeError('ORFS image identity changed')


class OrfsAdapter:
    @staticmethod
    def power_ready(engine):
        from workload_power import requires_vector_power
        report = engine.work/'power-estimate.json'
        return report.is_file() and (not requires_vector_power(engine.work)
                                     or read(report).get('measurement_type') == 'gate_vcd')

    @staticmethod
    def after_verification(e, verdict):
        if hasattr(e,'diagnose_accelerator'): e.diagnose_accelerator(verdict=verdict)

    @staticmethod
    def inspect_boundary(engine):
        from design_boundary import check_interface
        runtime=engine.job/'desktop-task.json'
        spec=read(runtime) if runtime.is_file() else {}
        task=admission_checks.task_for(engine.work)
        return check_interface(engine.job,engine.work,orfs.output_path(engine.work,engine.config,'results'),engine.config.get('DESIGN_NAME'),task,
                               lock=spec.get('interfaceLock'),history=spec.get('interfaceHistory',()),
                               input_hashes=engine.inputs)

    requires_power = True

    @staticmethod
    def repair(bridge, action, args, supervised):
        handler = {'repair_options': orfs_control.repair_options, 'route_probe': orfs_control.route_probe,
                   'restart': orfs_control.restart}[action]
        return handler(bridge, args, supervised)

    @staticmethod
    def evaluate_power(engine):
        from workload_power import evaluate_power
        return evaluate_power(engine)

    @staticmethod
    def review_functional(engine, power, findings, claims):
        orfs_review.review_power_report(power, findings)
        return orfs_review.review_metric_reports(engine.metrics(), findings, claims, getattr(engine,'config',None))

    automatic_repair = staticmethod(orfs_control.automatic_repair)
    repair_parameters = staticmethod(orfs_control.parameter_schema)
    metric_index = staticmethod(orfs_review.metric_index)
    review_metric_files = staticmethod(orfs_review.review_metric_files)
    review_metrics = staticmethod(orfs_review.review_metrics)

    @staticmethod
    def repeated_verification(work, timeout):
        from physical_checks import repeated_verification
        return repeated_verification(work, timeout)

    @staticmethod
    def repair_observation(engine):
        return orfs_control.repair_observation(engine.work)

    @staticmethod
    def checkpoint_options(engine, changes=None):
        return checkpoints.available(engine, changes or {})

    @staticmethod
    def power_results(engine):
        file = engine.work/'power-estimate.json'
        return read(file) if file.is_file() else None

    @staticmethod
    def review_sources(engine, phase):
        return {'route':['route-execution.json','placement-admission.json'],
                'signoff':['signoff-execution.json','power-estimate.json'],
                'failure':['verdict.json','rtl-functional/verdict.json','synthesis-admission.json',
                           'signoff-timing-recovery.json','route-execution.json','signoff-execution.json','placement-admission.json']}[phase]

    @staticmethod
    def metrics(engine):
        final = engine.flow/'final/metrics.json'
        if final.is_file():
            return read(final)
        return orfs.read_flow_metrics(engine.work, engine.config,
            final=engine.physical_stage_index > stages(engine).index('extracted_sta'))[0]

    @staticmethod
    def preflight(job, timeout):
        from doctor import probe_tools, probe_simulators
        image, versions = probe_tools()
        # Physical-only runs do not require a simulator unless explicitly contracted.
        if set(PINS.get('requires',{})).intersection(('verilator','iverilog','vvp')):
            versions.update(probe_simulators())
        return dict(image_id=image, platform=PLATFORM, library=LIBRARY, versions=versions)

    @staticmethod
    def validate_attempt(base, changes, input_dir):
        config = {**base, **changes}
        validate_changes(changes, config, PDK, base=base)
        orfs.config_text(config, input_dir)

    @staticmethod
    def prepare_attempt(target, config):
        stage_artifacts.initialize(target)
        return {key: config[key] for key in sorted(orfs.PARAMETERS.intersection(config))}

    @staticmethod
    def restore(engine, target, selection, source_job):
        config = read(target/'input/config.json')
        receipt = checkpoints.restore(engine, target, selection, config, source_job=source_job)
        if receipt['stage'] in ('placement', 'cts'):
            from orfs_preflight import probe_global_route
            probe_global_route(target, config, receipt['files'], engine.timeout, receipt['stage'])
        return receipt

    @staticmethod
    def timing_results(engine):
        metrics, source = orfs.read_flow_metrics(engine.work, engine.config, final=engine.physical_stage_index > stages(engine).index('extracted_sta'))
        corners = timing_corners(metrics)
        return dict(scope='extracted-post-route' if engine.physical_stage_index > stages(engine).index('extracted_sta') else 'implementation',
                    source=source.relative_to(engine.job).as_posix() if source.is_file() else None,
                    corners=corners, violations=[dict(corner=corner, check=name, value=value)
                    for corner, row in corners.items() for name, value in row.items()
                    if isinstance(value, (float,int)) and ((name.endswith('_violations') and value != 0)
                    or (name.endswith('_ns') and value < 0))])

    @staticmethod
    def execute(engine, step):
        if step == 'synthesis':
            from workload_power import check_rtl_workload
            try:
                check_rtl_workload(engine)
            except (OSError, ValueError) as exc:
                result = dict(returncode=1, passed=False, error=str(exc), failure_category='power_workload_preflight')
                save(engine.work/'power-preflight.json',result)
                return result
        if step == 'signoff':
            orfs.verified_inputs(engine.work)
            artifacts = orfs.publish_final(engine.work, engine.config, engine.timeout)
            metrics, source = orfs.read_flow_metrics(engine.work, engine.config, final=True)
            route_metrics = source.with_name(orfs.ROUTE_REPORT)
            save(engine.flow / 'final/metrics.json', metrics)
            save(
                engine.work / 'physical-evidence.json',
                dict(
                    metrics_schema=orfs.METRICS_SCHEMA,
                    artifact_schema=2,
                    artifacts=artifacts,
                    metrics_source=source.relative_to(engine.work).as_posix(),
                    metrics_sha256=sha(source),
                    route_metrics_sha256=sha(route_metrics) if route_metrics.is_file() else None,
                ),
            )
            return dict(returncode=0, artifacts=artifacts)
        worker = None if orfs.TCL_FIELDS.intersection(engine.config) else local_worker(engine)
        if worker or 'DRC_CELL_REPLACEMENTS' in engine.config:
            # A restored run can resume at GRT without indexing an earlier stage.
            # Always obtain the frozen library before validating a cell remap.
            stage_artifacts.snapshot_tools(engine.work)
        result = orfs.run_stage(engine.work, engine.config, step, engine.timeout, worker=worker)
        if step in ('floorplan', 'extracted_sta') and result.get('returncode') not in (0, 124, 125):
            log = engine.work / (step + '.log')
            diagnosis = power_diagnostic(log.read_text(encoding='utf-8', errors='replace')) if log.is_file() else None
            if diagnosis:
                names = diagnosis['macros'] or diagnosis['instances']
                result.update(failure_category='power_grid_connectivity', failure_diagnosis=diagnosis,
                              error=diagnosis['code'] + ' power grid connectivity failure'
                              + (': ' + ', '.join(names) if names else ''))
        if step == 'synthesis' and result['returncode'] == 0:
            boundary = engine.inspect_boundary()
            admitted = dict(
                passed=not boundary or boundary.get('passed') is True,
                status='mapped-interface-checked' if boundary else 'mapped-netlist-produced',
                boundary=boundary,
                power_inputs_isolated=orfs.isolated_power_inputs(engine.work,engine.config),
            )
            if not admitted['passed']:
                admitted.update(
                    error=boundary.get('error', 'Mapped interface differs'),
                    failure_category=boundary.get('failure_category', 'design_interface_changed'),
                )
                result.update(returncode=1, **{k: admitted[k] for k in ('error', 'failure_category')})
            save(engine.work / 'synthesis-admission.json', admitted)
            engine.diagnose_accelerator()
        return result

    def run_stage(self, engine, stage):
        if engine.project_stages:
            engine.record_stage(stage, 'running')
        if engine.physical_stage_index:
            previous = STAGES[engine.physical_stage_index - 1]
            receipt = read(engine.work / (previous + '-execution.json'))
            for role, row in receipt.get('handoffs', {}).items():
                file = (engine.work / row['path']).resolve()
                if not file.is_relative_to(engine.work) or sha(file) != row['sha256']:
                    raise ValueError(f'{stage}: changed {role} handoff from {previous}')
        result = engine.execute_physical_stage(stage)
        log = engine.work / (stage + '.log')
        if log.is_file():
            result['log'] = log.relative_to(engine.job).as_posix()
            if stage == 'route' or (stage == 'cts' and result.get('returncode')):
                orfs.route_diagnosis(engine.work, result, stage)
            if result.get('returncode'):
                with log.open('rb') as stream:
                    stream.seek(max(0, log.stat().st_size - 7000))
                    tail = stream.read().decode(errors='replace')
                result['failure_tail'] = tail
                if orfs.cts_repair_failure(stage, tail):
                    result.update(
                        failure_category='cts_hold_buffer_budget',
                        error='CTS hold repair exhausted its buffer budget',
                    )
        result['version'] = PINS['image']
        artifacts = {}
        if not result['returncode']:
            base = orfs.output_path(engine.work, engine.config, 'results')
            prefix = orfs.CHECKPOINTS.get(stage, '6_final.odb').removesuffix('.odb')
            for role, fmt in (
                ('design', 'odb'),
                ('netlist', 'v'),
                ('constraints', 'sdc'),
                ('layout', 'gds'),
                ('parasitics', 'spef'),
                ('geometry', 'def'),
            ):
                file = base / (
                    '1_2_yosys.v' if stage == 'synthesis' and role == 'netlist' else prefix + '.' + fmt
                )
                if file.is_file():
                    artifacts[role] = dict(
                        stage=stage,
                        format='verilog' if fmt == 'v' else fmt,
                        bytes=file.stat().st_size,
                        path=file.relative_to(engine.work).as_posix(),
                        sha256=sha(file),
                    )
        result['handoffs'] = artifacts
        logs = orfs.output_path(engine.work, engine.config, 'logs')
        names = {
            'synthesis': '1_synth',
            'floorplan': '2_4_floorplan_pdn',
            'placement': '3_5_place_dp',
            'cts': '4_1_cts',
            'route': '5_2_route',
            'extracted_sta': '6_report',
            'signoff': '6_report',
        }
        source = logs / (names[stage] + '.json')
        result['metrics'] = []
        if source.is_file():
            values = read(source)
            report = source.relative_to(engine.work).as_posix()
            digest = sha(source)
            for key, suffix, unit in [
                ('setup_ns', 'timing__setup__ws', 'ns'),
                ('hold_ns', 'timing__hold__ws', 'ns'),
                ('area_um2', 'design__instance__area__stdcell', 'um2'),
                ('drc', 'route__drc_errors', 'count'),
            ]:
                value = next((v for k, v in values.items() if k.endswith('__' + suffix)), None)
                if isinstance(value, (int, float)):
                    result['metrics'].append(
                        dict(
                            key=key,
                            value=value,
                            unit=unit,
                            corner=TECHNOLOGY['corner'] if unit == 'ns' else None,
                            coverage=stage,
                            report=report,
                            sha256=digest,
                        )
                    )
        if stage == 'route':
            result['steps'] = [
                dict(adapter='OpenROAD', substep=name, log=file.relative_to(engine.work).as_posix())
                for name in ('5_1_grt', '5_2_route', '5_3_fillcell')
                if (file := logs / (name + '.log')).is_file()
            ]
        return result

    def publish(self, engine, stage, status, result):
        engine.record_stage(stage, status, result)
        if status != 'failed':
            checkpoints.seal(engine, stage)
        else:
            checkpoints.seal(engine, stage, partial=True)


def publish_design_graph(self, stage):
    if stage == 'signoff':
        try:
            from analysis.design_graph import publish
            publish(self.work)
        except (OSError, ValueError, TypeError, KeyError, IndexError, OverflowError) as error:
            import sys
            print('Design graph unavailable: ' + str(error), file=sys.stderr)


def orfs_stage(self, name):
    if name=='synthesis' and not getattr(self,'physical_only',admission_checks.physical_only(self.work/'input')):
        with self.stage_commands('synthesis'):
            result=self.functional()
        if result.get('passed') is not True and result.get('deferred') is not True:
            self.failed=True
            failed=dict(passed=False,returncode=1,failure_category='rtl_regression')
            self.record_stage('synthesis', 'failed', failed)
            return self.event('synthesis',failed)
    physical_sequence = stages(self)[self.physical_stage_index:]
    if self.failed or not physical_sequence:
        raise ValueError('Current attempt cannot advance')
    if name == physical_sequence[0]:
        steps = physical_sequence[:1]
    elif not self.physical_only and name in ('route','signoff') and name in physical_sequence:
        steps = physical_sequence[:physical_sequence.index(name)+1]
    else:
        raise ValueError('Stage is out of sequence: '+name)
    result = None
    for step in steps:
        stage_started=time.monotonic()
        self.phase = step
        project = getattr(self, 'project_stages', None)
        cts_reused = project and step=='route' and (orfs.output_path(self.work,self.config,'results')/'4_cts.odb').is_file()
        if step=='route' and 'cts' not in stages(self) and not cts_reused and project:
            self.record_stage('cts', 'running')
        self.record_stage(step, 'running')
        try:
            with self.stage_commands(step):
                result = self.execute_physical_stage(step)
            self.failed = result.get('returncode') != 0
        except (OSError,ValueError,KeyError,TypeError) as error:
            self.failed = True
            result = dict(returncode=1,failure_category='orfs_stage_evidence',error=str(error))
        if not self.failed:
            self.physical_stage_index += 1
            self.stage_index = 3 if step=='signoff' else 2 if self.physical_stage_index>stages(self).index('route') else 1
            self.latest_checkpoint = dict(stage=step, completed=self.physical_stage_index, total=len(stages(self)))
        result.update(passed=not self.failed)
        result.setdefault('seconds',round(time.monotonic()-stage_started,3))
        log = self.work/f'{step}.log'
        if log.is_file():
            result['log'] = log.relative_to(self.job).as_posix()
            if step == 'route' and result.get('returncode') in (0, 1, 2, 124):
                orfs.route_diagnosis(self.work,result)
            if self.failed:
                with log.open('rb') as stream:
                    stream.seek(max(0,log.stat().st_size-7000))
                    result['failure_tail'] = stream.read().decode(errors='replace')
                if orfs.cts_repair_failure(step,result['failure_tail']):
                    result.update(failure_category='cts_hold_buffer_budget',
                                  error='ORFS CTS hold repair reached its buffer insertion budget (RSZ-0060)')
        save(self.work/f'{step}-execution.json',result)
        if step=='route' and 'cts' not in stages(self) and not (project and cts_reused):
            cts_done = (orfs.output_path(self.work,self.config,'results')/'4_cts.odb').is_file()
            cts_started = (orfs.output_path(self.work,self.config,'logs')/'4_1_cts.log').is_file()
            self.record_stage('cts', 'completed' if cts_done else 'failed' if cts_started else 'not_run',
                              result if cts_started and not cts_done else None)
        state = ('cancelled' if result.get('failure_category')=='cancelled' else 'failed') if self.failed else (
            'awaiting_acceptance' if step=='signoff' else 'completed')
        self.record_stage(step,state,result)
        if not self.failed:
            checkpoints.seal(self,step)
            self.publish_design_graph(step)
        elif step == 'route' and (result.get('failure_diagnosis') or {}).get('substage') in ('5_1_grt','5_2_route','5_3_fillcell'):
            checkpoints.seal(self,step,cts_only=True)
        if self.failed:
            checkpoints.seal(self,step,partial=True)
        self.event(step,result)
        if self.failed:
            break
    return result

def audit(self):
    # Run verifier in a separate process; LLM cannot supply a verdict.
    self.phase='independent_verify'
    contract=read(self.work/'input/verification-contract.json') if (self.work/'input/verification-contract.json').exists() else {}
    verdict_file=self.work/'verdict.json'
    previous_id=read(verdict_file).get('acceptance_id') if verdict_file.is_file() else None
    started=time.time()
    extend_until=(lambda: inherited_deadline(self.work,started)) if admission_checks.renewable(self.work) else None
    if getattr(self,'physical_only',False):
        budget=signoff_budget(read(self.job/'manifest.json'))
        timeout=LEGACY_OUTER_SECONDS if budget is None else budget+CLEANUP_SECONDS
    else:
        timeout=max(900,4*effective_timeout(contract,self.functional_timeout)+300)
    with self.stage_commands('signoff'):
        # This subprocess runs on the controller host. A Windows python3 alias
        # can point to the Store even when the bundled interpreter is active.
        result=command([sys.executable,'-E','-s','-B','-X','utf8',HERE/'verify.py','--work',self.work],self.work/'verifier.log',
                       timeout,extend_until=extend_until)
    save(self.work/'verify-execution.json',result)
    verdict=read(verdict_file) if verdict_file.is_file() else {}
    if (not verdict.get('acceptance_id') or verdict['acceptance_id']==previous_id or
            result['returncode']!=(0 if verdict.get('passed') is True else 1)):
        verdict=dict(passed=False,result_status='INCOMPLETE',failure_categories=['tool_failure'],
                     error='Verifier did not publish a fresh result consistent with its exit code')
    verdict['verifier_exit']=result['returncode']
    # Add the process exit evidence and publish the final generation before
    # the bridge reports the action, so summary/status files cannot lag
    # verdict.json after a re-verification.
    verdict = publish_acceptance(self.job, self.work, verdict)
    record_acceptance(self,verdict)
    verification_outputs = sorted(self.work.glob('verification-[0-9]*/verdict.json'))
    if verification_outputs and not verdict.get('error'):
        save(verification_outputs[-1], verdict)
    self.record_stage('signoff','passed' if verdict.get('passed') is True else 'failed',
                      {**verdict,'returncode':result['returncode'],
                       'seconds':verdict.get('verification_seconds',result.get('seconds'))})
    return self.event('verify',verdict)
