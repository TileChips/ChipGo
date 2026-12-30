"""EDA tool adapter. Controls jobs and budgets; has no authority to declare success."""
import json
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import time
from tool_runtime import publish_path, HERE, read, save, sha
from controller_runtime import (capture_stage_commands, ACTION_PROVENANCE, discard_rejected_admission,
                                effective_timeout, physical_only, PHYSICAL_POLICY)
from report_summary import summarize
from benchmark_spec import load as load_benchmark_spec
from acceptance import publish_acceptance, record_acceptance
from physical_flow import execute_stage, registered_adapter, StageAdapter, backend_for, project_records
from flow_contract import stages, LEGACY

STAGES = {name: None for name in ('synthesis','route','signoff')}
PHYSICAL_STAGES = LEGACY  # historical callers


class Engine:
    def __init__(self,job,benchmark,mode,max_attempts=2,timeout=1800,scenario='clean',input_dir=None, *, input_hashes=None, functional_timeout=None, recovery_job=None, recovery_checkpoint=None, project_artifacts=None, flow_schema=1, flow_profile=None, optimization_experiment=None):
        self.flow_schema = flow_schema
        self.flow_profile = flow_profile
        effective_timeout(None, functional_timeout)
        self.functional_timeout=functional_timeout
        self.job=Path(job).resolve()
        self.benchmark,self.mode,self.timeout=benchmark,mode,timeout
        self.max_attempts=max_attempts
        self.attempt=0
        self.stage_index=0
        self.physical_stage_index=0
        self.phase='input_frozen'
        self.failed=False
        self.events=[]
        self.evidence_hashes={}
        self.started=time.time()
        self.adapter = registered_adapter(flow_profile, flow_schema)
        self.project_stages = project_records(self.adapter, project_artifacts, self.job)
        self.job.mkdir(parents=True,exist_ok=False)
        owner = self.job.stat()
        try:
            self._admit(input_dir, input_hashes, scenario, recovery_job, recovery_checkpoint, optimization_experiment)
        except Exception:
            if not self.attempt:
                discard_rejected_admission(self.job, owner)
            raise

    def _admit(self, input_dir, input_hashes, scenario, recovery_job, recovery_checkpoint, optimization_experiment):
        tool_identity = self.stage_backend.preflight(self.job,self.timeout)
        if not input_dir:
            raise ValueError('Project design input required')
        self.input_dir=self.job/'admitted-input'
        shutil.copytree(Path(input_dir).resolve(),self.input_dir)
        self.inputs = {p.relative_to(self.input_dir).as_posix(): sha(p)
                       for p in sorted(self.input_dir.rglob('*')) if p.is_file()}
        if input_hashes is not None and self.inputs != input_hashes:
            raise ValueError('Container input hash mismatch after staging')
        config = read(self.input_dir/'config.json')
        if 'adapterEcos' in config:
            raise ValueError('adapterEcos is reserved for evidence-backed execution')
        if self.adapter:
            controller = [HERE/name for name in read(HERE/'flow-providers.json')['registeredSources']]
            image, pins = None, tool_identity
        else:
            from orfs_adapter import builtin_admission
            image, pins, controller = builtin_admission(config, self.input_dir)
        self.physical_only = physical_only(self.input_dir)
        spec=load_benchmark_spec(self.input_dir)
        manifest=dict(flowSchema=self.flow_schema,flowProfile=self.flow_profile,benchmark=self.benchmark,mode=self.mode,max_attempts=self.max_attempts,timeout_per_stage=self.timeout,
             image=image,pins=pins,tool_identity=tool_identity,scenario=scenario,inputs=self.inputs,
             project_design=True,task=read(self.input_dir/'task-requirements.json') if (self.input_dir/'task-requirements.json').exists() else None,benchmark_spec=spec,admitted_config=config,controller={p.relative_to(HERE).as_posix(): sha(p) for p in controller})
        if self.physical_only:
            manifest['verificationPolicy'] = PHYSICAL_POLICY
        if self.functional_timeout is not None:
            manifest['functional_timeout']=self.functional_timeout
        save(self.job/'manifest.json',manifest)
        self.recovery_job=None
        previous = None
        initial={'PLACE_DENSITY':.30} if scenario=='placement-pressure' else {}
        if self.physical_only and recovery_job:
            inherit = False
            try:
                previous=read(recovery_job/'manifest.json')
                required=('verificationPolicy','inputs','tool_identity','admitted_config')
                if not recovery_checkpoint and not (optimization_experiment or {}).get('operator_direct'):
                    required+=('controller',)
                if not self.adapter and not recovery_checkpoint and not optimization_experiment:
                    import checkpoints
                    ordinal = read(recovery_job/'status.json')['attempt']
                    source = recovery_job/f'attempt-{ordinal:02d}'
                    if ((source/'checkpoints/signoff.json').is_file()
                            and all(previous.get(k)==manifest.get(k) for k in required if k not in ('controller','inputs'))
                            and checkpoints.physical_controller(previous)==checkpoints.physical_controller(manifest)
                            and checkpoints.power_recovery_changes(source,self.input_dir,previous['inputs'],self.inputs) is not None):
                        required = tuple(k for k in required if k not in ('controller','inputs'))
                        recovery_checkpoint = dict(baseline_attempt=ordinal,checkpoint_stage='signoff')
                # An explicit ORFS selection may accompany newly frozen scripts.
                # restore() verifies the complete input delta against that attempt.
                readmitted = (not self.adapter and recovery_checkpoint and not optimization_experiment
                              and previous.get('inputs') != manifest['inputs'])
                # A full restart can inherit knobs without reusing any physical
                # files. Keep the original project baseline in admitted_config
                # so successive script-only edits do not erase earlier repairs.
                task, prior_task = manifest.get('task') or {}, previous.get('task') or {}
                same_task = (task.get('id') and task.get('version') is not None
                             and all(task.get(k) == prior_task.get(k) for k in ('id', 'version'))
                             and all(previous['admitted_config'].get(k) == config.get(k)
                                     for k in ('DESIGN_NAME', 'PDK', 'STD_CELL_LIBRARY')))
                inherit = not self.adapter and not optimization_experiment and same_task
                if readmitted or inherit:
                    required = ('verificationPolicy','tool_identity','flowSchema')
                if all(previous.get(key)==manifest.get(key) for key in required):
                    ordinal=(recovery_checkpoint or {}).get('baseline_attempt',read(recovery_job/'status.json')['attempt'])
                    attempt=recovery_job/f'attempt-{ordinal:02d}'
                    relative='config.json'
                    if sha(attempt/'input'/relative)!=read(attempt/'input-lock.json')[relative]:
                        raise ValueError('Previous effective configuration changed')
                    effective=read(attempt/'input'/relative)
                    if inherit or readmitted:
                        from repair_policy import inherited_parameters
                        initial = inherited_parameters(previous['admitted_config'], effective, config, task)
                        # Measured instance IDs and cell substitutions are valid
                        # only on their sealed physical database.
                        from checkpoints import ORDER
                        if not recovery_checkpoint or recovery_checkpoint['checkpoint_stage'] not in ORDER[ORDER.index('cts'):]:
                            deferred = sorted(initial.keys() & {'ELECTRICAL_UPSIZE', 'DRC_CELL_REPLACEMENTS'})
                            for name in deferred:
                                del initial[name]
                            if deferred:
                                manifest['remeasure_after_routing'] = deferred
                        manifest['inherited_parameters'] = sorted(initial)
                        save(self.job/'manifest.json', manifest)
                    else:
                        initial={k:v for k,v in effective.items() if config.get(k)!=v}
                    self.recovery_job=recovery_job
            except (OSError,ValueError,KeyError,TypeError):
                if recovery_checkpoint or inherit:
                    raise
        if self.adapter and recovery_job and not recovery_checkpoint and not optimization_experiment:
            previous=read(recovery_job/'manifest.json')
            # Admission metadata includes the new task version. Every design
            # input, including RTL, SDC and memory files, must still match.
            if self.adapter.design_inputs(previous.get('inputs',{}))==self.adapter.design_inputs(manifest['inputs']):
                ordinal=read(recovery_job/'status.json')['attempt']
                source=recovery_job/f'attempt-{ordinal:02d}'
                for stage in reversed(stages(self)[:-1]):
                    if (source/'checkpoints'/(stage+'.json')).is_file() and self.adapter.compatible(previous,manifest,stage):
                        self.recovery_job=recovery_job
                        recovery_checkpoint=dict(baseline_attempt=ordinal,checkpoint_stage=stage)
                        break
        if optimization_experiment:
            self._start_optimization(optimization_experiment, recovery_checkpoint, manifest, previous)
            return
        if recovery_checkpoint and not self.recovery_job:
            raise ValueError('The frozen admission does not match the checkpoint source')
        self.new_attempt(initial,controlled_checkpoint=recovery_checkpoint,
                         source_job=self.recovery_job if recovery_checkpoint else None)

    def _start_optimization(self, optimization_experiment, recovery_checkpoint, manifest, previous):
        if not self.physical_only or not self.recovery_job:
            raise ValueError('The optimization must preserve the frozen physical admission')
        if self.adapter and (previous.get('flowProfile') != self.flow_profile or self.adapter.profile.get('testOnly')
                             or previous.get('controller') != manifest['controller']):
            raise ValueError('Registered optimization requires the same production profile and controller')
        ordinal = optimization_experiment['baseline_attempt']
        source = self.recovery_job/f'attempt-{ordinal:02d}'
        verdict_file = source/'verdict.json'
        verdict = read(verdict_file) if verdict_file.is_file() else {}
        source_status = read(self.recovery_job/'status.json')
        operator_failure = (optimization_experiment.get('operator_direct') is True
                            and source_status.get('attempt') == ordinal
                            and (source_status.get('failed') is True or verdict.get('passed') is False))
        review_file = source/'model-decision.json'
        review = read(review_file) if review_file.is_file() else {}
        reviewed_failure = (
            optimization_experiment.get('reviewed_branch') is True
            and source_status.get('attempt') == ordinal and review.get('attempt') == ordinal
            and (source_status.get('failed') is True or verdict.get('passed') is False)
            and review.get('phase') == 'failure' and review.get('source') == 'model'
            and review.get('decision', {}).get('action') == 'terminate'
            and review.get('evidence') and all(
                (self.recovery_job/e['path']).resolve().is_relative_to(source.resolve())
                and sha(self.recovery_job/e['path']) == e['sha256'] for e in review['evidence']))
        if verdict.get('passed') is not True and not operator_failure and not reviewed_failure:
            raise ValueError('An independent acceptance is required for an optimization baseline')
        baseline_config = source/'input/config.json'
        if sha(baseline_config) != read(source/'input-lock.json')['config.json']:
            raise ValueError('The optimization baseline configuration changed')
        base = read(baseline_config)
        changes = optimization_experiment['changes']
        patch = changes
        if self.adapter:
            patch = self.adapter.optimization_patch(source, base, changes, recovery_checkpoint, verdict)
        elif not changes or any(base.get(key) == value for key,value in changes.items()):
            raise ValueError('The experiment contains an unchanged parameter')
        if recovery_checkpoint:
            receipt = source/'checkpoints'/(recovery_checkpoint['checkpoint_stage']+'.json')
            if sha(receipt) != optimization_experiment['checkpoint_sha256']:
                raise ValueError('The selected optimization checkpoint changed')
        change_record = dict(schema=1, reason=optimization_experiment['reason'],diff=changes,
                             source='operator' if optimization_experiment.get('operator_direct') else 'approved-request',
                             optimization_request_id=optimization_experiment['request_id'],
                             source_attempt=ordinal,source_run=self.recovery_job.name)
        self.new_attempt(patch,base_config=base,controlled_checkpoint=recovery_checkpoint,
                         source_job=self.recovery_job if recovery_checkpoint else None,change_record=change_record)

    @staticmethod
    def check_toolchain(expected):
        from orfs_adapter import check_toolchain
        check_toolchain(expected)


    def event(self,action,result):
        parent=self.events[-1]['index'] if self.events else None
        lock=self.work/'input-lock.json' if getattr(self,'work',None) else None
        input_hashes=read(lock) if lock and lock.is_file() else self.inputs
        output_files=[]
        if getattr(self,'work',None) and self.work.exists():
            candidates=set(self.work.glob('*.*'))
            if not getattr(self, 'adapter', None):
                candidates.update(self.flow.joinpath('final').glob('metrics.json'))
            candidates.update(self.work.glob('*-functional/*.log'))
            candidates.update(self.work.glob('verification-*/*/*.log'))
            refs=(result.get('evidence') or result.get('evidence_refs') or []) if isinstance(result,dict) else []
            candidates.update(self.job/ref['path'] for ref in refs if isinstance(ref,dict) and isinstance(ref.get('path'),str))
            for p in sorted(candidates):
                if p.suffix not in ('.json','.jsonl','.log','.rpt','.sdc','.md','.lyrdb','.lvsdb') or not p.resolve().is_relative_to(self.work):
                    continue
                try:
                    stat=p.stat()
                    if not p.is_file(): continue
                    identity=(stat.st_size,stat.st_mtime_ns,stat.st_ctime_ns)
                    cached=self.evidence_hashes.get(p)
                    if cached is None or cached[0]!=identity:
                        cached=self.evidence_hashes[p]=(identity,sha(p))
                    output_files.append(dict(path=p.relative_to(self.job).as_posix(),sha256=cached[1]))
                except (OSError,ValueError): pass
        result_dict=result if isinstance(result,dict) else {}
        event=dict(index=len(self.events)+1,run_id=self.job.name,elapsed_seconds=round(time.time()-self.started,3),attempt=self.attempt,
                   source=ACTION_PROVENANCE.get().get('source','unknown'),request_id=ACTION_PROVENANCE.get().get('request_id'),
                   stage=getattr(self,'phase','unknown'),phase=getattr(self,'phase','unknown'),action=action,parent_event=parent,
                   input_hashes=input_hashes,output_files=output_files[:1000],
                   tool_versions=read(self.job/'manifest.json').get('tool_identity',{}) if (self.job/'manifest.json').is_file() else {},
                   config_diff=result_dict.get('changes') or result_dict.get('config_diff') or {},
                   verdict=result_dict.get('verdict') or result_dict.get('result_status'),
                   evidence_refs=result_dict.get('evidence') or result_dict.get('evidence_refs') or [],
                   failure_category=result_dict.get('failure_category') or ('tool_failure' if result_dict.get('returncode', 0) not in (0, None) else None),
                   returncode=result.get('returncode') if isinstance(result,dict) else None,result=result)
        self.events.append(event)
        with (self.job/'events.jsonl').open('a') as f:
            f.write(json.dumps(event,ensure_ascii=False,allow_nan=False)+'\n')
        previous = read(self.job/'status.json') if (self.job/'status.json').exists() else {}
        save(self.job/'status.json',{**previous, 'attempt':self.attempt,'stage_index':self.stage_index,
             'failed':self.failed,'last_event':event})
        print(f'[{self.job.name}] {action}: {json.dumps(result,ensure_ascii=False)[:220]}',flush=True)
        return result

    @property
    def stage_backend(self) -> StageAdapter:
        return backend_for(self)

    def new_attempt(self,changes,*,base_config=None,controlled_checkpoint=None,change_record=None,source_job=None):
        self.release_worker()
        if self.max_attempts is not None and self.attempt>=self.max_attempts:
            raise ValueError('attempt budget exhausted')
        base=base_config if base_config is not None else dict(self.config) if self.attempt else read(self.input_dir/'config.json')
        task=read(self.input_dir/'task-requirements.json') if (self.input_dir/'task-requirements.json').exists() else {}
        locks=dict(task.get('executionPolicy',{}).get('physical_locks',{}))
        requirements=task.get('requirements',{})
        declared_die=(requirements.get('definition',requirements).get('physical') or {}).get('die_area_um')
        if declared_die and 'DIE_AREA' in changes:
            from repair_policy import rectangle
            if rectangle(changes['DIE_AREA'])!=list(map(float,declared_die)):raise ValueError('USER_PHYSICAL_LOCK: DIE_AREA')
        locked_changes = changes
        if locks and not getattr(self, 'adapter', None):
            from repair_policy import canonical_parameters
            locks, locked_changes = canonical_parameters(locks), canonical_parameters(changes)
        for key,value in locks.items():
            if key in locked_changes and locked_changes[key]!=value:raise ValueError('USER_PHYSICAL_LOCK: '+key)
        backend = self.stage_backend
        backend.validate_attempt(base, changes, self.input_dir)
        ordinal=self.attempt+1
        work=self.job/f'attempt-{ordinal:02d}'
        config={**base, **changes}
        with TemporaryDirectory(prefix='.attempt-',dir=self.job) as temporary:
            staged=Path(temporary)/'attempt'
            shutil.copytree(self.input_dir,staged/'input')
            save(staged/'input/config.json',config)
            save(staged/'input-lock.json',{p.relative_to(staged/'input').as_posix():sha(p)
                                           for p in (staged/'input').rglob('*') if p.is_file()})
            identity=dict(attempt=ordinal,config_sha256=sha(staged/'input/config.json'),
                          parameters=backend.prepare_attempt(staged, config),
                          input_lock_sha256=sha(staged/'input-lock.json'))
            save(staged/'implementation-identity.json',identity)
            if change_record:
                save(staged/'attempt-change.json',{**change_record,'attempt':ordinal})
            reuse=None
            if controlled_checkpoint:
                reuse=backend.restore(self,staged,controlled_checkpoint,source_job)
                if self.flow_schema == 2 and reuse['stage'] == 'signoff':
                    from physical_flow import record_signoff_delivery
                    record_signoff_delivery(staged)
            if getattr(self,'flow_profile',None) and self.flow_profile.get('runtime')=='ssh':
                from types import SimpleNamespace
                self.adapter.admit(SimpleNamespace(job=self.job, work=staged, attempt=ordinal, timeout=self.timeout))
            publish_path(staged, work)
        self.attempt=ordinal
        self.work=work
        self.config=config
        self.stage_index=0
        self.physical_stage_index=reuse['completed'] if reuse else 0
        self.stage_index=3 if self.physical_stage_index>=len(stages(self)) else 2 if self.physical_stage_index>stages(self).index('route') else 1 if self.physical_stage_index else 0
        self.phase='input_frozen'
        self.latest_checkpoint=None
        self.controlled_checkpoint=controlled_checkpoint
        self.failed=False
        if self.project_stages and not getattr(self,'adapter',None):
            import stage_artifacts
            for step in stage_artifacts.STAGES:
                self.record_stage(step, 'not_run')
        if reuse:
            self.phase=reuse.get('review_phase',reuse['stage'])
            self.latest_checkpoint=dict(stage=reuse['stage'],completed=self.physical_stage_index,total=len(stages(self)))
            if 'resume_step' in reuse:
                self.latest_checkpoint.update(resume_step=reuse['resume_step'],review_phase=reuse['review_phase'])
            if not getattr(self,'adapter',None) and (not source_job or self.project_stages):
                for step in stages(self)[:self.physical_stage_index]:
                    if step=='route' and self.flow_schema == 1:
                        self.record_stage('cts', 'reused')
                    self.record_stage(step, 'reused')
                if self.flow_schema == 1 and reuse['stage'] in ('cts','global_route','detail_route','fillcell'):
                    self.record_stage('cts', 'reused')
        return self.event('new_attempt',dict(changes=changes,attempt=self.attempt,implementation_identity=identity))

    def record_stage(self, stage, status, result=None):
        import stage_artifacts
        project = getattr(self, 'project_stages', None)
        if (self.work/'stages').is_dir() and (project or status not in ('running', 'not_run')):
            try:
                stage_artifacts.index_stage(self.work, self.config, stage, project=project,
                                            status=status, result=result)
            except (OSError, ValueError, subprocess.SubprocessError) as error:
                if not project:
                    raise
                save(self.work/f'{stage}-artifact-error.json',dict(stage=stage,status=status,error=str(error)))
                try:
                    stage_artifacts.index_stage(self.work, self.config, stage, project=project,
                                                status=status, result=result, index_error=str(error))
                except (OSError, ValueError):
                    pass

    def stage_commands(self, stage):
        return capture_stage_commands(self.work/f'{stage}-commands.jsonl' if getattr(self, 'project_stages', None) else None)

    @property
    def flow(self):
        return self.work/'input/runs/flow'

    def inspect_boundary(self):
        return self.stage_backend.inspect_boundary(self)

    def diagnose_accelerator(self, **evidence):
        from accelerator_diagnosis import summarize as accelerator_diagnosis
        try:
            return accelerator_diagnosis(self.work,self.config['DESIGN_NAME'],**evidence)
        except (OSError, ValueError, KeyError, TypeError, RecursionError):
            return None

    def timing_results(self):
        return self.stage_backend.timing_results(self)

    def metrics(self):
        return self.stage_backend.metrics(self)

    def release_worker(self):
        if worker := getattr(self, '_orfs_worker', None):
            worker.close()

    def stage(self, name):
        result = None
        try:
            if getattr(self,'flow_schema',1)==2:
                result = execute_stage(self,name,self.stage_backend)
                if result.get('passed') and not self.adapter:
                    self.publish_design_graph(name)
            else:
                result = self.orfs_stage(name)
            return result
        finally:
            if not result or not result.get('passed'):
                self.release_worker()

    def publish_design_graph(self, stage):
        from orfs_adapter import publish_design_graph
        return publish_design_graph(self, stage)

    def orfs_stage(self, name):
        from orfs_adapter import orfs_stage
        return orfs_stage(self, name)

    def execute_physical_stage(self, step):
        return self.stage_backend.execute(self, step)

    def deferred_verification(self):
        task = self.work/'input/task-requirements.json'
        return task.is_file() and read(task).get('verificationPolicy') == 'post-route'

    def functional(self):
        if getattr(self,'physical_only',False):
            return dict(passed=None, status='not-performed', next_actions=['eda_advance'])
        import verification_admission as admission_checks
        from functional import verify as functional
        out=self.work/'rtl-functional'
        self.phase='functional'
        if out.exists():
            if admission_checks.adaptive(self.work):
                fixed=admission_checks.task_for(self.work).get('acceptanceSource') in ('maintainer','specification-reference')
                return admission_checks.checked_rtl(self.work, out, fixed=fixed)
            return read(out/'verdict.json')
        if self.deferred_verification():
            result = dict(passed=None, deferred=True, reason='Functional verification scheduled after physical implementation; no pass claimed')
            save(out/'verdict.json', result)
            return self.event('functional', result)
        if admission_checks.adaptive(self.work):
            fixed=admission_checks.task_for(self.work).get('acceptanceSource') in ('maintainer','specification-reference')
            return self.event('functional',admission_checks.rtl(self.work,out,fixed=fixed,timeout=self.functional_timeout))
        return self.event('functional',functional(self.work/'input',out,execution_timeout=self.functional_timeout))

    def audit(self):
        if getattr(self,'adapter',None):
            self.phase='independent_verify'
            verdict = self.adapter.verify(self)
            change = self.work / 'attempt-change.json'
            if verdict.get('evidenceSchema') == 1 and change.is_file():
                from signoff_protocol import comparison

                record = read(change)
                ordinal = record.get('parentAttempt')
                if type(ordinal) is int and 0 < ordinal < self.attempt:
                    relative = f'attempt-{ordinal:02d}/verdict.json'
                    parent = self.job / relative
                    pins = {row['path']: row['sha256'] for row in record.get('sourceEvidence', [])}
                    if parent.is_file() and pins.get(relative) == sha(parent):
                        prior = read(parent)
                        if prior.get('acceptance_id') == record.get('acceptanceId') and prior.get('flowProfile') == verdict['flowProfile']:
                            verdict['repairComparison'] = comparison(prior, verdict)
            if verdict['result_status'] == 'FAIL' and not verdict.get('evidenceSchema') and any(
                rule.get('ecoTrigger') for rule in self.adapter.repair_parameters().values()
            ):
                from signoff_eco import findings

                verdict['signoffFindings'] = findings(self.work, verdict)
            verdict=publish_acceptance(self.job,self.work,verdict)
            record_acceptance(self,verdict)
            return self.event('verify',verdict)
        from orfs_adapter import audit
        return audit(self)

    def read_report(self,path):
        target=(self.job/path).resolve()
        if not target.is_relative_to(self.job) or not target.is_file():
            raise ValueError('report path must name a file inside this job')
        if target.suffix not in ('.json','.jsonl','.log','.rpt','.sdc','.txt','.v','.sv','.vh','.tcl','.md','.lyrdb','.lvsdb'):
            raise ValueError('unsupported report type')
        text=target.read_text(errors='replace')
        # OpenSTA lists the worst paths first. Keep both ends of long reports.
        excerpt=text if len(text)<=18000 else text[:12000]+'\n[... middle omitted ...]\n'+text[-6000:]
        return dict(path=path,sha256=sha(target),text=excerpt,truncated=len(text)>18000,totalCharacters=len(text),summary=summarize(text))

    def inspect(self):
        paths = [p for p in self.work.rglob('*') if p.is_file() and p.suffix in ('.log','.rpt','.json')]
        priority = lambda p: (0 if p.name in ('verdict.json','constraint-admission.json','synthesis-admission.json') else 1 if p.parent == self.work else 2, str(p.relative_to(self.job)))
        paths.sort(key=priority)
        return dict(attempt=self.attempt,stage_index=self.stage_index,failed=self.failed,metrics=self.metrics(),
                    reports=[str(p.relative_to(self.job)) for p in paths[:500]],
                    report_count=len(paths), reports_truncated=len(paths)>500)
