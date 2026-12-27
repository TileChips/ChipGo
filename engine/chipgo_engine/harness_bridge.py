"""Bounded JSON-line EDA service for the real DeepSeek Harness tool plugin."""
import contextlib
import json
import os
import re
from hashlib import sha256
import signal
import sys
import time
from tool_runtime import HERE, read, save, sha
from controller_runtime import RUNTIME, observation, ACTION_PROVENANCE
from physical_flow import backend_for
from runtime import DesktopEngine, cleanup, compact
from diagnostics import next_actions
from rtl_feedback import frontend_feedback
from acceptance import publish_acceptance, recover_failed_verdict
from engineering import review_metric_files, select_metrics
from workflow import next_action, PHYSICAL_PLAN
import task_cost
import idle_resume
import model_supervision
from flow_contract import stages
from resources import configure_swap
from stage_failure import stage_failure
import signoff_eco


class Bridge:
    def __init__(self):
        self.engine = None
        self.functional_ok = False
        self.functional_deferred = False
        self.plan = None
        self.reviewed = set()
        self.repairs = set()
        self.verdict = None
        self.frontend_feedback = None

    def assess_frontend_feedback(self):
        if self.frontend_feedback or 'failure' not in self.reviewed: return self.frontend_feedback
        e=self.engine
        if getattr(e,'physical_only',False): return None
        available=False
        self.frontend_feedback=frontend_feedback(e,self.verdict,available)
        if self.frontend_feedback:
            save(e.work/'rtl-feedback.json',self.frontend_feedback)
        return self.frontend_feedback

    def blocked(self, category, action, arguments=None, **details):
        return dict(blocked=True, failure_category=category, next_actions=[action],
                    next_action=dict(name=action,arguments=arguments or {}), **details)

    def evidence(self):
        e = self.engine
        return [{'path': str(p.relative_to(e.job)), 'sha256': sha(p)}
                for p in sorted(e.work.glob('*.json')) if p.is_file()]

    def stage_failure(self):
        return stage_failure(self.engine)

    def measure_power(self):
        e = self.engine
        e.activity('Post-route power analysis')
        with e.stage_commands('signoff'):
            try:
                return backend_for(e).evaluate_power(e)
            except (OSError, ValueError) as error:
                result = dict(passed=False, returncode=1, failure_category='power_analysis_failed',
                              error=str(error), report=f'{e.work.name}/power-failure.json',
                              instruction='Review the power failure, repair the workload in the working copy, then call eda_restart(design, reason).')
                save(e.work/'power-failure.json',result)
                e.phase = 'power'
                e.failed = True
                return e.event('power',result)

    def begin(self, spec):
        configure_swap(spec)
        task_cost.configure(spec.get('taskCost'))
        self.recovery_run = bool((spec.get('harness') or {}).get('recovery_reason') or (spec.get('harness') or {}).get('optimization'))
        with task_cost.phase('recovery' if self.recovery_run else 'implementation'):
            task_cost.check_wall()
        import re
        if self.engine: raise ValueError('A flow already belongs to this turn')
        if not re.fullmatch(r'[a-zA-Z0-9_-]{1,60}', spec['tag']): raise ValueError('Invalid tag')
        if not spec.get('input_dir'): raise ValueError('Project design input required')
        if spec['scenario'] not in ('clean', 'placement-pressure'): raise ValueError('Invalid scenario')
        if spec['attempts'] is not None and (type(spec['attempts']) is not int or not 1 <= spec['attempts'] <= 1000): raise ValueError('Invalid attempt budget')
        if type(spec['timeout']) is not int or not 30 <= spec['timeout'] <= 86400: raise ValueError('Invalid timeout')
        recovery_job=None
        old_tag=(spec.get('harness') or {}).get('supersedes')
        if (spec.get('harness') or {}).get('recovery_reason') and spec.get('sessionId') and old_tag and re.fullmatch(r'[a-zA-Z0-9_-]{1,60}',old_tag):
            candidate=RUNTIME/'runs'/old_tag
            try:
                if not candidate.is_symlink() and read(candidate/'desktop-task.json').get('sessionId')==spec['sessionId']:
                    recovery_job=candidate
            except (OSError,ValueError,TypeError):
                pass
        if spec.get('handoff_source'):
            source=spec['handoff_source']
            if not re.fullmatch(r'dsh-[0-9]+-[a-f0-9]+',source):raise ValueError('Invalid handoff source')
            recovery_job=RUNTIME/'runs'/source
            if read(recovery_job/'desktop-task.json').get('sessionId')!=spec.get('sessionId'):raise ValueError('Handoff owner changed')
        self.engine = DesktopEngine(RUNTIME/'runs'/spec['tag'], spec['benchmark'], 'eda-harness',
                                    spec['attempts'], spec['timeout'], spec['scenario'],input_dir=spec.get('input_dir'),
                                    input_hashes=spec.get('inputHashes'),
                                    functional_timeout=spec.get('functional_timeout'),recovery_job=recovery_job,
                                    recovery_checkpoint=spec.get('recovery_checkpoint'),
                                    optimization_experiment=spec.get('optimization_experiment'),
                                    project_artifacts=spec.get('projectArtifacts'),flow_schema=spec.get('flowSchema',1),flow_profile=spec.get('flowProfile'))
        e = self.engine
        manifest = read(e.job/'manifest.json')
        manifest.update(architecture='deepseek-harness-eda', harness=spec['harness'], provider=spec['provider'])
        save(e.job/'manifest.json', manifest)
        save(e.job/'desktop-task.json', {k: v for k, v in spec.items() if k not in ('provider',)})
        return dict(tag=e.job.name, state=self.state(), tool_versions=manifest['pins'])

    def reconcile_ssh(self, engine, pending):
        action=pending['action']
        args=pending['args']
        if action=='stage':
            name=args['name']
            index=stages(engine).index(name)
            if index!=engine.physical_stage_index:raise ValueError('Remote recovery stage mismatch')
            checkpoint=engine.work/'checkpoints'/(name+'.json')
            receipt=engine.work/(name+'-execution.json')
            if checkpoint.is_file() and receipt.is_file() and read(checkpoint)['completedReceipts'].get(name)==sha(receipt):
                engine.physical_stage_index=index+1
                engine.stage_index=3 if name=='signoff' else 2 if index>=stages(engine).index('route') else 1
                engine.phase=name
                engine.latest_checkpoint=dict(stage=name,completed=index+1,total=len(stages(engine)))
                return read(receipt)
            prior=engine.work/'checkpoints'/(stages(engine)[index-1]+'.json') if index else None
            save(engine.work/'handoffs.json',read(prior)['artifacts'] if prior else {})
        elif action=='verify':
            verdict_file=engine.work/'verdict.json'
            if verdict_file.is_file():
                verdict=read(verdict_file)
                verify_id=sha256(pending['request'].encode()).hexdigest()[:16]
                if (verdict.get('verification_receipt') or '').startswith('steps/verify/'+verify_id+'-'):
                    self.verdict=verdict
                    self.write_summary()
                    return compact(verdict)
        else:raise ValueError('Unsupported remote recovery action')
        return self._execute(action,args,reattach=True)

    def recovery_state(self, failure=None):
        e=self.engine
        if (self.verdict or {}).get('passed') is True:status='accepted'
        elif self.frontend_feedback:status='scope_blocked' if self.frontend_feedback.get('status')=='physical_only_scope_exhausted' else 'rtl_candidate_required'
        elif (e.failed or self.verdict) and getattr(e,'max_attempts',None) is not None and e.attempt>=e.max_attempts:status='budget_exhausted'
        elif failure or (self.verdict or {}).get('passed') is False:status='needs_diagnosis'
        else:status='in_progress'
        return dict(status=status,proof_of_infeasibility=False,attempts_used=e.attempt,run_attempt_limit=getattr(e,'max_attempts',None),note='A blocked controller or exhausted budget does not prove the RTL cannot be implemented')

    def placement_probe_observed(self):
        from orfs_control import placement_probe_observed
        return placement_probe_observed(self)

    def automatic_repair(self, failure):
        policy = getattr(backend_for(self.engine), 'automatic_repair', None)
        return policy(self, failure) if policy else None

    def signoff_repair_options(self):
        if not getattr(self.engine, 'adapter', None):
            return None
        return signoff_eco.options(self.engine, self.verdict or {})

    def state(self):
        e = self.engine
        if not e: return dict(started=False, next_actions=['begin'])
        if self.verdict is None and getattr(e,'phase',None) == 'independent_verify' and getattr(e,'work',None):
            recovered = recover_failed_verdict(e.job, e.work, e.attempt)
            if recovered is not None:
                self.verdict = recovered
                try:
                    self.write_summary()
                except Exception:
                    self.verdict = None
                    raise
        backend = backend_for(e)
        failure = self.stage_failure()
        physical = getattr(e,'physical_only',False)
        actions = next_actions(e.stage_index,e.failed,physical or self.functional_ok or self.functional_deferred,self.plan,self.reviewed,self.verdict)
        if not backend.requires_power:
            actions = [a for a in actions if a != 'power']
        if model_supervision.enabled(e):
            selected=model_supervision.decision(e)
            phase='verify' if self.verdict else ('input' if e.physical_stage_index==0 else stages(e)[e.physical_stage_index-1])
            actions=['state','inspect','read','review:'+('failure' if e.failed or (self.verdict and self.verdict.get('passed') is False) else phase)]
            if selected and not selected.get('used'):
                chosen=selected['decision']
                actions.append(chosen['action']+(':'+chosen['stage'] if chosen['action']=='stage' else ''))
        if failure and failure['category'] in ('rtl_regression','mapped_gate_regression','power_workload_preflight','power_analysis_failed'):
            actions = [action for action in actions if action != 'restart']
            if 'failure' in self.reviewed:
                actions.append('begin:recovery')
        recovery=self.recovery_state(failure)
        return dict(flowSchema=getattr(e,"flow_schema",1),flowProfile=(getattr(e,"flow_profile",None) or {}).get("id","orfs"),tag=e.job.name, attempt=e.attempt, stage_index=e.stage_index, phase=getattr(e,'phase','unknown'), failed=e.failed,recovery=recovery,
                    signoff_repair=self.signoff_repair_options(),
                    model_supervised=model_supervision.enabled(e),model_decision=model_supervision.decision(e),
                    checkpoint_options=backend.checkpoint_options(e),
                    progress_version=len(getattr(e,'events',[])),
                    verificationPolicy='physical-signoff' if physical else None,
                    physical_stage_index=getattr(e,'physical_stage_index',None) if physical else None,
                    checkpoint=getattr(e,'latest_checkpoint',None) if physical else None,
                    review_metrics=({phase:review_metric_files(e,phase) for phase in ('route','signoff')}
                                    if physical else None),
                    functional_pass=None if physical or self.functional_deferred else self.functional_ok, functional_deferred=self.functional_deferred, plan=self.plan, reviewed=sorted(self.reviewed),
                    frontend_feedback=self.frontend_feedback,
                    constraint_provenance=read(e.work/'input/task-requirements.json').get('constraintProvenance', {'status':'unrecorded'}) if (e.work/'input/task-requirements.json').is_file() else {'status':'unrecorded'},
                    stage_failure=failure,automatic_repair=self.automatic_repair(failure),
                    next_actions=(['state','read','inspect','optimize_rtl','begin:rtl_candidate'] if self.frontend_feedback and self.frontend_feedback.get('status')=='rtl_revision_required' else
                                  actions),
                    repair_parameters=backend.repair_parameters(), timing_evidence=e.timing_evidence(),
                    repair_observation=backend.repair_observation(e), requires_power=backend.requires_power,
                    evidence=self.evidence(), metrics=e.metrics(), power=backend.power_evidence(e), current_verdict=compact(self.verdict) if self.verdict else None,
                     result_status=(self.verdict or {}).get('result_status') if self.verdict else None,
                     verifier_updated=bool(not getattr(e,'adapter',None) and self.verdict and self.verdict.get('verifier_sha256')!=sha(HERE/'verify.py')))

    def execute(self, action, args):
        if action in ('verify', 'power') or (action == 'stage' and args.get('name') == 'signoff') or (action == 'review' and args.get('phase') == 'signoff'):
            phase = 'delivery'
        elif action in ('restart','restore') or getattr(self.engine,'attempt',0)>1 or getattr(self,'recovery_run',False):
            phase = 'recovery'
        elif action in ('inspect','read','review','state','next'):
            phase = 'diagnosis'
        else:
            phase = 'implementation'
        try:
            with task_cost.phase(phase, action if action not in ('advance','next','state') else None):
                if action in ('stage','functional','restart','power','verify','route_probe'):
                    task_cost.check_wall()
                result = self._execute(action,args)
                if (action in ('begin','stage','power','verify','review') and self.engine and
                        (getattr(self.engine,'flow_profile',None) or {}).get('runtime')=='ssh'):
                    idle_resume.remote_snapshot(self)
                if result.get('failure_category') == 'task_cost_budget_exhausted' and not result.get('blocked'):
                    return {**result, **self.blocked('task_cost_budget_exhausted','task_budget')}
                return result
        except task_cost.CostExhausted as error:
            return self.blocked('task_cost_budget_exhausted','task_budget',reason=str(error))

    def _execute(self, action, args, *, reattach=False):
        if action == 'begin': return self.begin(args)
        if action == 'restore':
            if self.engine or not re.fullmatch(r'[a-zA-Z0-9_-]{1,60}',args['tag']):
                raise ValueError('Invalid idle restore')
            task_cost.configure(args.get('taskCost'))
            engine=DesktopEngine.__new__(DesktopEngine)
            engine.initialize_desktop_worker()
            remote=args.get('remote') is True
            restored=idle_resume.restore(self,engine,RUNTIME/'runs'/args['tag'],args['resumeSha256'],args['sessionId'],remote=remote)
            if remote:
                pending=restored.pop('pending',None)
                try:
                    if pending:
                        decision=model_supervision.decision(engine) or {}
                        if not decision.get('used') or decision.get('execution_request')!=pending['request']:
                            raise ValueError('SSH recovery review identity changed')
                        with task_cost.phase('delivery' if pending['action']=='verify' else 'implementation'):
                            outcome=self.reconcile_ssh(engine,pending)
                        restored['reconciled']={**pending,'result':outcome}
                    idle_resume.remote_snapshot(self)
                    restored['state']=self.state()
                finally:
                    engine.remote_reconciling=False
            return restored
        if action == 'park':
            return idle_resume.park(self)
        if action == 'close':
            self.close(args.get('model_calls', 0)); return dict(closed=True)
        e = self.engine
        if not e: raise ValueError('Call eda_begin before flow actions')
        if action in ('next', 'advance'):
            if model_supervision.enabled(e):
                receipt=model_supervision.decision(e)
                selected=(receipt or {}).get('decision',{})
                if not receipt or receipt.get('used') or selected.get('action') in ('inspect','finish'):
                    return dict(blocked=selected.get('action')!='finish',complete=selected.get('action')=='finish',
                                reason='Model review required',state=self.state(),
                                next_action=dict(name='eda_review',arguments={}))
                arguments={'name':selected.get('stage')} if selected['action']=='stage' else {}
                if selected['action']=='restart':
                    return self.blocked('explicit_repair_required','eda_restart')
                if selected['action']=='route_probe':
                    return self.blocked('explicit_probe_required','eda_route_probe')
                result=self.execute(selected['action'],arguments)
                return dict(executed=dict(action=selected['action'],arguments=arguments,source=receipt['source']),
                            result=result,state=self.state(),requires_model_review=True)
            feedback=self.assess_frontend_feedback()
            state=self.state()
            if feedback:
                physical_only=feedback.get('status')=='physical_only_scope_exhausted'
                return dict(blocked=True,complete=False,reason='No remaining implemented repair hypothesis within physical-only scope' if physical_only else 'RTL candidate requested under the confirmed task scope',
                            next=dict(action='inspect' if physical_only else 'optimize_rtl',blocked=True,reason=feedback['reason']),
                            frontend_feedback=feedback,state=state)
            selected=next_action({**state,'current_verdict':state.get('current_verdict') or {}})
            if action=='next' or selected is None or selected.get('blocked'):
                return dict(next=selected,state=state,complete=selected is None,blocked=bool(selected and selected.get('blocked')))
            final_action = selected['action'] in ('verify','power') or (
                selected['action']=='review' and selected['arguments'].get('phase')=='signoff')
            if args.get('delivery_only') is True and not final_action:
                return dict(state=state,**self.blocked('task_cost_delivery_reserve','task_budget',
                    reason='Only final acceptance and delivery may use the reserve'))
            token=ACTION_PROVENANCE.set({**ACTION_PROVENANCE.get(),'source':'rule-controller'})
            try:
                result=self.execute(selected['action'],selected['arguments'])
            finally:
                ACTION_PROVENANCE.reset(token)
            return dict(executed={**selected,'source':'rule-controller'},result=result,state=self.state(),
                        **({'blocked':True,'next_action':result.get('next_action'),'failure_category':result.get('failure_category')} if result.get('blocked') else {}))
        if not reattach and not getattr(e,'remote_reconciling',False):e.checkpoint()
        supervised=model_supervision.enabled(e)
        duplicate_check = getattr(backend_for(e), 'repeated_verification', None) if action == 'verify' else None
        if duplicate_check and not reattach and getattr(e,'physical_only',False) and duplicate_check(e.work,getattr(e,'timeout',None)):
            if 'failure' in self.reviewed:
                return self.blocked('identical_signoff_already_recorded','eda_repair_policy')
            return self.blocked('identical_signoff_already_recorded','eda_review',
                                {'phase':'failure','evidence_refs':[(e.work/'verdict.json').relative_to(e.job).as_posix()]},
                                reason='Review the existing failed acceptance before choosing a repair.')
        if supervised and action in model_supervision.EXECUTION_ACTIONS and action!='restart':
            if action!='route_probe' and not reattach:
                model_supervision.authorize(e,action,args)
                if (getattr(e,'flow_profile',None) or {}).get('runtime')=='ssh' and action in ('stage','verify'):
                    idle_resume.remote_snapshot(self,dict(action=action,args=args,request=model_supervision.decision(e)['execution_request']))
        if supervised and action == 'review':
            selected = args.get('decision') or {}
            script_failure = (
                getattr(e, 'adapter', None) and (self.verdict or {}).get('result_status') == 'FAIL'
            )
            if script_failure and args.get('phase') != 'failure':
                return self.blocked(
                    'failure_review_required', 'eda_review', arguments={'phase': 'failure'}
                )
            candidate = None
            if selected.get('action') in ('restart', 'terminate'):
                eco = self.signoff_repair_options()
                if eco is not None:
                    offered = {candidate['id']: candidate for candidate in eco['candidates']}
                    available = {key: row for key, row in offered.items() if row['budget']['ready']}
                    cited = set(args.get('evidence_refs') or [])
                    if selected['action'] == 'restart':
                        candidate = offered.get(selected.get('candidate_id'))
                        if not candidate:
                            return self.blocked(
                                eco.get('blocked') or 'signoff_eco_selection_required',
                                'eda_repair_policy',
                                signoffRepair=eco,
                            )
                        if not candidate['budget']['ready']:
                            return self.blocked(
                                'signoff_eco_budget_exhausted',
                                'eda_repair_policy',
                                budget=candidate['budget'],
                            )
                        if not {ref['path'] for ref in candidate['evidence']}.issubset(cited):
                            return self.blocked(
                                'signoff_eco_evidence_required',
                                'eda_repair_policy',
                                candidate=candidate,
                            )
                    elif available:
                        rejected = selected.get('rejected_candidates') or {}
                        if not isinstance(rejected, dict) or any(
                            not isinstance(rejected.get(key), str)
                            or not rejected[key].strip()
                            or not {ref['path'] for ref in row['evidence']}.issubset(cited)
                            for key, row in available.items()
                        ):
                            return self.blocked(
                                'untried_evidence_backed_repair',
                                'eda_repair_policy',
                                signoffRepair=eco,
                            )
            if (
                not getattr(e, 'adapter', None)
                and (args.get('decision') or {}).get('action') == 'terminate'
            ):
                candidate = self.automatic_repair(self.stage_failure())
                if (
                    candidate
                    and candidate.get('basis') != 'exploratory_parameter'
                    and not (args.get('decision') or {}).get('capability_gap')
                ):
                    return self.blocked(
                        'untried_evidence_backed_repair',
                        'eda_repair_policy',
                        arguments={'repair_changes': candidate['changes']},
                        candidate=candidate,
                        checkpoint_options=backend_for(e).checkpoint_options(e, candidate['changes']),
                    )
            result = model_supervision.review(e, args)
            if candidate and selected.get('action') == 'restart':
                result['next_action'] = dict(
                    name='eda_restart',
                    arguments=dict(
                        candidate_id=candidate['id'],
                        changes=candidate['changes'],
                        checkpoint=candidate['checkpoint'],
                        reason=selected['reason'],
                    ),
                )
            self.reviewed.add(args['phase'])
            return e.event('review', result)
        if self.verdict and self.verdict['passed'] and action not in ('state', 'read', 'power','review'):
            raise ValueError('This implementation is already independently verified')
        if action == 'state': return self.state()
        if action in ('repair_options', 'restart', 'route_probe'):
            return backend_for(e).repair(self, action, args, supervised)
        if action == 'plan':
            plan = args.get('steps')
            if not isinstance(plan, list) or len(plan) != (7 if supervised else 5) or any(not isinstance(x, str) or not x.strip() or len(x)>600 for x in plan):
                raise ValueError('Supply one concise plan entry per pipeline stage')
            self.plan = plan; save(e.job/'harness-plan.json', dict(steps=plan, attempt=e.attempt))
            return e.event('plan', dict(steps=plan))
        if action == 'functional':
            if getattr(e,'physical_only',False):
                return e.functional()
            result = e.functional(); self.functional_ok = result.get('passed') is True
            self.functional_deferred = result.get('deferred') is True
            if not self.functional_ok and not self.functional_deferred: e.failed=True
            return result
        if action == 'stage':
            if getattr(e,'physical_only',False) and e.failed:
                return self.blocked('stage_not_ready','eda_inspect')
            if not self.plan and getattr(e,'physical_only',False):
                self.execute('plan',{'steps':list(stages(e)) if supervised and getattr(e,"flow_schema",1)==2 else list(model_supervision.STAGES) if supervised else PHYSICAL_PLAN})
            if not self.plan or not (getattr(e,'physical_only',False) or self.functional_ok or self.functional_deferred):
                raise ValueError('Current plan and successful RTL functional test required')
            if args['name'] == 'signoff' and 'route' not in self.reviewed: raise ValueError('Review current route evidence before signoff')
            e.activity('EDA · '+args['name'])
            if supervised or not getattr(e,'physical_only',False) or args.get('single'):
                return e.stage(args['name'])
            target=args['name']
            if target not in ('synthesis','route','signoff') or e.stage_index!=('synthesis','route','signoff').index(target):
                return dict(blocked=True,failure_category='stage_not_ready',next_actions=['eda_advance'])
            result={}
            while not e.failed and e.physical_stage_index<=stages(e).index(target):
                result=e.stage(stages(e)[e.physical_stage_index])
                if result.get('checkpoint_reuse'):
                    break
            return result
        if action == 'read': return e.read_report(args['path'])
        if action == 'power':
            if not backend_for(e).requires_power:
                return self.blocked('unsupported_adapter_capability', 'eda_state')
            if getattr(e,'physical_only',False) and (e.stage_index<3 or e.failed):
                return self.blocked('stage_not_ready','eda_advance')
            prior = backend_for(e).power_evidence(e)
            if (self.verdict or {}).get('passed') and prior is not None:
                return prior
            return self.measure_power()
        if action == 'inspect': return {**e.inspect(), 'state': self.state()}
        if action == 'review':
            phase = args['phase']
            if phase not in ('route', 'signoff', 'failure'): raise ValueError('Invalid review phase')
            physical=getattr(e,'physical_only',False)
            if physical and ((phase=='route' and e.stage_index<2) or (phase=='signoff' and e.stage_index<3)):
                return self.blocked('stage_not_ready','eda_advance')
            if physical and phase=='failure' and not e.failed and not (self.verdict and not self.verdict['passed']):
                return self.blocked('failure_required','eda_advance')
            if phase == 'route' and e.stage_index < 2: raise ValueError('Route has not completed')
            if phase == 'signoff' and e.stage_index < 3: raise ValueError('Signoff has not completed')
            if phase == 'failure' and not e.failed and not (self.verdict and not self.verdict['passed']): raise ValueError('No current failure')
            refs = args.get('evidence_refs', [])
            if args.get('automatic') or (physical and not refs):
                names=backend_for(e).review_sources(e,phase)
                refs=[str((e.work/name).relative_to(e.job)) for name in names if (e.work/name).is_file()]
                failure = self.stage_failure() if phase=='failure' else None
                if failure:
                    refs = [failure['report'], *[ref for ref in refs if ref.replace('\\','/') != failure['report']]][:6]
                lvs = (self.verdict or {}).get('lvs_diagnosis') if phase=='failure' else None
                if lvs and lvs.get('stage'):
                    checks = sorted(e.work.glob('verification-[0-9]*/physical-checks.json'))
                    if checks:
                        refs = [checks[-1].relative_to(e.job).as_posix(), *refs][:6]
                    args = {**args, 'findings':args.get('findings') or
                            f"LVS {lvs['status']} at {lvs['stage']}; evaluate other completed checks independently."}
                if physical and phase!='failure':
                    refs=list(dict.fromkeys([*refs,*(row['path'] for row in review_metric_files(e,phase))]))[:6]
                elif phase!='failure' and e.timing_evidence()['source']:
                    refs.append(e.timing_evidence()['source'])
                args={**args,'findings':args.get('findings') or 'Harness measured review'}
            if physical and (not isinstance(refs,list) or not refs or len(refs)>6):
                return self.blocked('review_evidence_missing','eda_state')
            if not refs or len(refs)>6: raise ValueError('Cite 1–6 current-attempt report paths')
            cited = []
            for ref in refs:
                p = (e.job/ref).resolve()
                if not p.is_relative_to(e.work) or not p.is_file(): raise ValueError('Review must reference current-attempt evidence')
                cited.append(dict(path=ref, sha256=sha(p)))
            findings=args.get('findings') or ('Harness measured review' if physical else '')
            if not isinstance(findings, str) or not findings.strip() or len(findings)>2400: raise ValueError('Concise findings required')
            power=read(e.work/'power-estimate.json') if (e.work/'power-estimate.json').is_file() else None
            selected=[]
            if physical:
                try:
                    selected=select_metrics(e,phase,args.get('metric_ids'))
                    facts=backend_for(e).review_metrics(e, phase, args.get('claims'))
                except (OSError,ValueError,TypeError,KeyError) as error:
                    return self.blocked('review_evidence_invalid','eda_state',error=str(error),
                                        available_metrics=review_metric_files(e,phase))
            else:
                facts=backend_for(e).review_functional(e, power, findings, args.get('claims'))
            self.reviewed.add(phase)
            record=dict(phase=phase, findings=findings, evidence=cited, attempt=e.attempt,
                        metric_refs=selected, analysis_evidence=dict(power=power, metrics=facts, timing=e.timing_evidence(), claims=args.get('claims'),
                                               raw_metrics_power_corner='unspecified-do-not-infer',
                                               comparison_tool='eda_compare',scope='Current attempt only; text is not independent acceptance'))
            save(e.work/('harness-review-'+phase+'.json'), record)
            if phase=='failure': self.assess_frontend_feedback()
            if physical:
                receipt=e.work/('harness-review-'+phase+'.json')
                summary={**record,'metric_refs':selected[:12], 'metric_count':len(selected),
                         'metric_index':review_metric_files(e,phase), 'review_receipt':receipt.relative_to(e.job).as_posix()}
                return e.event('review',summary)
            return e.event('review', record)
        if action == 'verify':
            if getattr(e,'physical_only',False):
                if e.stage_index!=3 or e.failed:
                    return self.blocked('stage_not_ready','eda_advance')
                if 'signoff' not in self.reviewed:
                    return self.blocked('signoff_review_required','eda_review',{'phase':'signoff'})
            if e.stage_index != 3 or not (getattr(e,'physical_only',False) or self.functional_ok or self.functional_deferred) or 'signoff' not in self.reviewed: raise ValueError('All stages and current signoff review required before independent verification')
            backend = backend_for(e)
            if backend.requires_power and not backend.power_ready(e):
                measured = self.measure_power()
                if e.failed:
                    return measured
            e.activity('Independent acceptance')
            verdict_file = e.work/'verdict.json'
            previous_id = read(verdict_file).get('acceptance_id') if verdict_file.is_file() else None
            try:
                self.verdict = e.audit()
            except OSError:
                recovered = recover_failed_verdict(e.job, e.work, e.attempt)
                if not recovered or recovered['acceptance_id'] == previous_id:
                    raise
                self.verdict = recovered
            after_verification = getattr(backend_for(e), 'after_verification', None)
            if after_verification:
                after_verification(e, self.verdict)
            self.write_summary()
            e.event('final_report', dict(result_status=self.verdict.get('result_status'), verdict_sha256=sha(e.work/'verdict.json')))
            e.ui_state='passed' if self.verdict['passed'] else 'running';e.activity('Independent acceptance passed' if self.verdict['passed'] else 'Acceptance failed, pending diagnosis')
            return compact(self.verdict)
        raise ValueError('Unknown EDA capability')

    def write_summary(self, model_calls=0, error=None):
        e=self.engine; v=self.verdict or {}
        result_status=v.get('result_status') or ('INCOMPLETE' if not self.verdict else 'FAIL')
        failures=compact(v).get('failures', [])
        if not v and e.failed:
            for event in reversed(e.events):
                result=event.get('result', {})
                if result.get('passed') is False or result.get('returncode'):
                    failures=[dict(category='execution',phase=event['action'],
                                   reason=(result.get('admission') or {}).get('error') or result.get('error') or 'Stage failed; inspect the cited log',
                                   log=result.get('log'), tail=result.get('failure_tail') or result.get('tail','')[-3000:])]
                    break
        summary=dict(tag=e.job.name,benchmark=e.benchmark,mode='eda-harness',scenario=read(e.job/'manifest.json')['scenario'],
                     completed_stage_count=e.physical_stage_index if getattr(e,'flow_schema',1)==2 else e.stage_index, acceptance_evaluated=bool(self.verdict),
                     failures=failures,
                     passed=v.get('passed'),rtl2gds_complete=v.get('rtl2gds_complete'),
                     result_status=result_status,invalid_benchmark=v.get('invalid_benchmark',False),
                     functional_pass=v.get('functional_pass'),physical_pass=v.get('physical_pass'),
                     timing_pass=v.get('timing_pass'),attempts=e.attempt,seconds=round(time.time()-e.started,3),
                     decisions=model_calls,verdict=str((e.work/'verdict.json').relative_to(RUNTIME.parent)),error=error)
        if self.verdict:
            # One publish boundary updates verdict, summary, engine status and
            # desktop status from the same acceptance result.  The explicit
            # summary patch preserves controller timing/error fields.
            project = getattr(e, 'project_stages', None)
            verdict_file = e.work/'verdict.json'
            previous_digest = sha(verdict_file) if project and verdict_file.is_file() else None
            final = publish_acceptance(e.job, e.work, self.verdict,
                                       summary_patch=summary,
                                       desktop_patch={'activity': 'Independent acceptance passed' if self.verdict.get('passed') else 'Acceptance failed'})
            if getattr(e,'flow_schema',1)==2:
                from physical_flow import record_acceptance
                record_acceptance(e,final)
            if project and not getattr(e,'adapter',None) and (previous_digest!=sha(verdict_file) or (e.work/'signoff-artifact-error.json').is_file()):
                e.record_stage('signoff', 'passed' if final['passed'] else 'failed',
                               {**final, 'returncode':final.get('verifier_exit'),
                                'seconds':final.get('verification_seconds')})
        else:
            save(e.job/'summary.json',summary)

    def close(self, model_calls=0, cancelled=False):
        e=self.engine
        if not e: return
        e.release_worker()
        e.stopped.set()
        e.watcher.join(timeout=2)
        if not getattr(e,'adapter',None): cleanup(e.job)
        passed=bool(self.verdict and self.verdict['passed'])
        error=None if passed else ('Stopped by user' if cancelled else None)
        self.write_summary(model_calls,error)
        e.ui_state='passed' if passed else 'cancelled' if cancelled else 'failed' if e.failed or self.verdict else 'closed'; e.write_status(error=error)


if __name__ == '__main__':
    bridge=Bridge()
    def stop(_signum,_frame):
        bridge.close(cancelled=True); raise SystemExit(130)
    signal.signal(signal.SIGTERM,stop)
    try:
        for line in sys.stdin:
            request={}
            try:
                request=json.loads(line)
                if not isinstance(request,dict):
                    request={}; raise ValueError('Expected a JSON object')
                os.environ['EDA_BRIDGE_REQUEST_ID']=str(request['id'])
                token=ACTION_PROVENANCE.set(request.get('provenance') or {})
                try:
                    with contextlib.redirect_stdout(sys.stderr):
                        result=bridge.execute(request['action'],request.get('arguments',{}))
                finally:
                    ACTION_PROVENANCE.reset(token)
                    os.environ.pop('EDA_BRIDGE_REQUEST_ID',None)
                response=dict(id=request['id'],result=observation(result))
            except Exception as exc: response=dict(id=request.get('id'),error=str(exc))
            print(json.dumps(response,ensure_ascii=False,allow_nan=False),flush=True)
    finally:
        if bridge.engine and not bridge.engine.stopped.is_set(): bridge.close(cancelled=True)
