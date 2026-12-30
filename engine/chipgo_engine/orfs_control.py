"""Built-in ORFS diagnostic probes, parameter repair and checkpoint selection."""
import json
import shutil
from hashlib import sha256

import checkpoints
import model_supervision
from common import IMAGE, read, save, sha
from file_lock import exclusive_lock
from flow_contract import stages
from orfs_flow import config_text, run_stage
from routing_progress import compare_congestion
from config_probe import memory_preflight
from repair_policy import parameter_schema, validate_changes, change_plan
from electrical import repair_observation
from physical_repair import internal_drc_cells
from optimization.repair import automatic_repair as automatic_repair, library_readmission
from optimization.strategy import strategy_change
import orfs_exploration


def route_probe_ready(bridge):
    e=bridge.engine
    return (getattr(e,'physical_stage_index',0)==3 and not e.failed and
            (e.work/'checkpoints/placement.json').is_file() and
            any(read(file).get('failure_category') in ('cts_hold_buffer_budget','global_route_timeout','global_route_congestion')
                for phase in ('route','cts') for file in e.job.glob(f'attempt-*/{phase}-execution.json')))

def placement_probe_observed(bridge):
    e=bridge.engine
    digest=sha(e.work/'checkpoints/placement.json')
    for file in e.work.glob('route-probes/*/receipt.json'):
        row=read(file)
        if row.get('checkpoint_sha256')!=digest:
            continue
        if row.get('status') in ('congested','initial_route_complete'):
            return True
        for comparison in row.get('comparisons',[]):
            sample=comparison.get('measurements') or {}
            if (row.get('status')=='timeout' and comparison.get('status')=='comparable'
                    and sample.get('coverage')=='reported-markers-only' and sample.get('markers',0)>0
                    and sample.get('round') is not None and sample.get('iteration') is not None
                    and isinstance(sample.get('after'),(int,float)) and sample['after']>0):
                return True
    return False


def repair_options(bridge, args, supervised):
    e = bridge.engine
    failure=bridge.stage_failure()
    candidate=bridge.automatic_repair(failure)
    pivot = strategy_change(e, failure, bridge.verdict)
    local = candidate and 'DRC_CELL_REPLACEMENTS' in candidate['changes']
    if candidate:
        rollback=checkpoints.available(e,candidate['changes'])
        if local:
            # The source cells were observed in this exact implementation.
            # A newer boundary from a different attempt is not interchangeable.
            boundary=next((row for row in rollback.get('checkpoints',()) if row['attempt']==e.attempt), None)
            if boundary:
                rollback={**rollback, 'recommended':boundary}
                candidate={**candidate, 'checkpoint':boundary['checkpoint']}
            else:
                local=False
                candidate=None
        if candidate:
            candidate={**candidate, 'expected_benefit':candidate['reason'],
                       'risk':'May regress timing, area or another physical check; independent reacceptance required',
                       'rollback':rollback, 'authority':'suggestion-only; model review required'}
    readmission=library_readmission(e,bridge.verdict) if supervised and not failure and not local else None
    lvs=(bridge.verdict or {}).get('lvs_verification') or {}
    gaps=[]
    if (lvs.get('well_tie_evidence') or {}).get('missing_contact_geometry'):
        gaps.append('No verified compatible well-contact master or insertion/export control is available; density changes cannot create missing geometry')
    probes=sorted(e.work.glob('route-probes/*/receipt.json'))
    probe_results=[read(file) for file in probes]
    probe_options=None
    if failure and failure['category'] in ('global_route_timeout','global_route_congestion') or route_probe_ready(bridge):
        boundary='cts' if failure else 'placement'
        cts=[row for row in checkpoints.available(e,{})['checkpoints'] if row['stage']==boundary and row['attempt']==e.attempt]
        if cts:
            probe_options=dict(checkpoint={'baseline_attempt':cts[0]['attempt'],'checkpoint_stage':boundary},checkpoint_sha256=cts[0]['sha256'],
                               adjustments=[e.config.get('ROUTING_LAYER_ADJUSTMENT'),.25,.15],
                               remaining=orfs_exploration.remaining_slots(e.work),
                               timeout_seconds=min(600,e.timeout),iterations=5)
    return dict(**({'readmission_repair':readmission} if readmission else {}),
                **({'strategy_change':pivot} if pivot else {}),
                checkpoint_options=checkpoints.available(e,args.get('changes',{})),
                exploration=orfs_exploration.options(e, supervised, args.get('changes', {})),
                candidate=candidate,route_probe=probe_options,
                probe_receipts=[{key:row[key] for key in ('receipt','status','adjustment','checkpoint_sha256','comparisons')}
                                for row in probe_results],
                capability_gaps=gaps,state=bridge.state())


def route_probe(bridge, args, supervised):
    e = bridge.engine
    action = 'route_probe'
    if not supervised or not getattr(e,'physical_only',False):
        raise ValueError('A model-supervised physical run is required')
    if 'exploration' in args:
        return orfs_exploration.run(e, args)
    failure=bridge.stage_failure()
    if not (failure and failure['category'] in ('global_route_timeout','global_route_congestion') or route_probe_ready(bridge)):
        return bridge.blocked('global_route_failure_required','eda_state')
    selection=args.get('checkpoint')
    boundary='cts' if failure else 'placement'
    if selection!={'baseline_attempt':e.attempt,'checkpoint_stage':boundary}:
        raise ValueError('Select the current sealed checkpoint from eda_repair_policy')
    adjustment=args.get('routing_layer_adjustment')
    changes={} if adjustment is None else {'ROUTING_LAYER_ADJUSTMENT':adjustment}
    validate_changes(changes)
    requirements=read(e.work/'input/task-requirements.json')
    locks=requirements.get('executionPolicy',{}).get('physical_locks',{})
    if any(key in locks and e.config.get(key)!=value for key,value in changes.items()):
        raise ValueError('Probe cannot modify a locked parameter')
    config={**e.config,**changes}
    digest=checkpoints.restore(e,e.work,selection,config,copy=False)
    deadline=min(600,e.timeout)
    identity=[digest,config,IMAGE,deadline,5]
    key=sha256(json.dumps(identity,sort_keys=True).encode()).hexdigest()
    parent=e.work/'route-probes'
    target=parent/key
    receipt=target/'receipt.json'
    # Older releases keyed only on the checkpoint and config. Verify their measured budget.
    legacy=parent/sha256(json.dumps([digest,config],sort_keys=True).encode()).hexdigest()
    for candidate in (target,legacy):
        if (candidate/'receipt.json').is_file() and (candidate/'fixture.json').is_file():
            row=read(candidate/'receipt.json')
            fixture=read(candidate/'fixture.json')
            if ([row.get('checkpoint_sha256'),fixture.get('config'),row.get('image'),
                 row.get('probe_deadline_seconds'),row.get('probe_iterations')]==identity
                    and row.get('receipt')==(candidate/'receipt.json').relative_to(e.job).as_posix()):
                return {**row,'reused':True}
    with exclusive_lock(e.work/'exploration.lock'):
        if target.exists() or (legacy.exists() and not (legacy/'receipt.json').exists()):
            return bridge.blocked('route_probe_incomplete','eda_repair_policy')
        if not orfs_exploration.remaining_slots(e.work):
            return bridge.blocked('route_probe_limit','eda_repair_policy')
        model_supervision.authorize(e,action,args)
        target.mkdir(parents=True,exist_ok=False)
        save(target/'fixture.json',dict(checkpoint=selection,checkpoint_sha256=digest,config=config,image=IMAGE))
    shutil.copytree(e.work/'input',target/'input',ignore=shutil.ignore_patterns('runs'))
    save(target/'input-lock.json',read(e.work/'input-lock.json'))
    reuse=checkpoints.restore(e,target,selection,config)
    e.activity('EDA · route_probe')
    result=run_stage(target,config,'route',deadline,probe_progress=e.work/'route-probe-progress.json')
    record={**result,'scope':'initial-global-route-diagnostic','checkpoint':selection,
            'checkpoint_sha256':reuse['manifest_sha256'],'configuration_sha256':sha(target/'implementation/config.mk'),
            'image':IMAGE,'adjustment':config.get('ROUTING_LAYER_ADJUSTMENT'),'receipt':receipt.relative_to(e.job).as_posix()}
    comparisons=[]
    for previous in sorted(parent.glob('*/receipt.json')):
        prior=read(previous)
        comparison=compare_congestion(prior,record)
        comparisons.append(dict(baseline=prior['receipt'],status='comparable' if comparison else 'insufficient_evidence',
                                measurements=comparison))
    record['comparisons']=comparisons
    save(receipt,record)
    e.event('route_probe',{'status':record['status'],'receipt':record['receipt'],'seconds':record['seconds']})
    return record


def _comparison_baseline(e, args, supervised, changes, comparison, base):
    if args.get('comparison') is None and isinstance(comparison,dict):
        # Older tools exposed the selector as attempt/stage. Accept
        # mixed spellings only when they identify one unambiguous checkpoint.
        comparison = comparison.copy()
        for alias, key in (('attempt','baseline_attempt'), ('stage','checkpoint_stage')):
            if alias in comparison and (key not in comparison or comparison[key] == comparison[alias]):
                comparison[key] = comparison.pop(alias)
    if not isinstance(comparison,dict) or set(comparison)!={'baseline_attempt','checkpoint_stage'}:
        raise ValueError('Use checkpoint_options.recommended.checkpoint from eda_repair_policy(repair_changes): {baseline_attempt, checkpoint_stage}')
    if not getattr(e,'physical_only',False) or (not supervised and (not args.get('hypothesis') or not 1<=len(changes)<=3)):
        raise ValueError('Controlled comparison requires physical signoff, a hypothesis and 1–3 changed parameters')
    ordinal=comparison.get('baseline_attempt')
    if type(ordinal) is not int or not 1<=ordinal<=e.attempt:
        raise ValueError('Invalid baseline attempt')
    baseline=e.job/f'attempt-{ordinal:02d}'
    config=baseline/'input/config.json'
    if sha(config)!=read(baseline/'input-lock.json')['config.json']:
        raise ValueError('Baseline configuration changed')
    baseline_config=read(config)
    if not supervised or args.get('comparison') is not None:
        base=baseline_config
    if any(base.get(key)==value for key,value in changes.items()):
        raise ValueError('Every comparison parameter must change relative to the baseline')
    return comparison, base


def _clock_rebuild_base(engine, base, changes):
    # A previous route's per-instance names have no meaning in a new tree.
    # Never discard an explicitly requested or frozen patch.
    if not ({'CTS_CLUSTER_SIZE', 'CTS_CLUSTER_DIAMETER'} & changes.keys()
            and 'ELECTRICAL_UPSIZE' in base and 'ELECTRICAL_UPSIZE' not in changes):
        return base
    task = engine.work/'input/task-requirements.json'
    locks = read(task).get('executionPolicy', {}).get('physical_locks', {}) if task.is_file() else {}
    if 'ELECTRICAL_UPSIZE' in locks:
        raise ValueError('USER_PHYSICAL_LOCK: ELECTRICAL_UPSIZE requires the original CTS tree')
    return {key:value for key,value in base.items() if key != 'ELECTRICAL_UPSIZE'}


def _stale_driver_batch(engine, verdict, proposed, checkpoint):
    """Generated instance names can be recycled by a different synthesis run."""
    batch = proposed.get('ELECTRICAL_UPSIZE')
    if not batch:
        return False
    measured = (verdict or {}).get('measured_repairs') or {}
    prior = {row['instance']: row for source in (engine.config, measured)
             for row in source.get('ELECTRICAL_UPSIZE', [])}
    if not any(prior.get(row['instance']) == row for row in batch):
        return False
    # An inherited or measured row is tied to its own pre-route database.
    # Checkpoint restoration additionally verifies the ODB and input hashes.
    return (not checkpoint or checkpoint.get('baseline_attempt') != engine.attempt
            or checkpoint.get('checkpoint_stage') not in checkpoints.ORDER[checkpoints.ORDER.index('cts'):])


def restart(bridge, args, supervised):
    e = bridge.engine
    action = 'restart'
    if getattr(e,'physical_only',False):
        if not supervised and not e.failed and not (bridge.verdict and not bridge.verdict['passed']):
            return bridge.blocked('failure_required','eda_advance')
        if not supervised and 'failure' not in bridge.reviewed:
            return bridge.blocked('failure_review_required','eda_review',{'phase':'failure'})
        if e.max_attempts is not None and e.attempt>=e.max_attempts:
            return bridge.blocked('budget_exhausted','eda_repair_policy')
        try:
            validate_changes(args.get('changes',{}))
        except ValueError as error:
            return bridge.blocked('invalid_repair_parameters','eda_state',error=str(error),
                                allowed_parameters=parameter_schema(), repair_observation=repair_observation(e.work))
    if not supervised and not e.failed and not (bridge.verdict and not bridge.verdict['passed']): raise ValueError('Restart requires an actual tool or independent verification failure')
    if not supervised and 'failure' not in bridge.reviewed: raise ValueError('Diagnose and review the actual failure first')
    failure = bridge.stage_failure()
    changes = args.get('changes', {})
    before_config=dict(getattr(e,'config',{}))
    if supervised and route_probe_ready(bridge) and not placement_probe_observed(bridge):
        return bridge.blocked('placement_route_evidence_required','eda_repair_policy',
                            instruction='Current placement is legal. Compare measured route congestion before abandoning it. Choose route_probe or run the formal route; HPWL alone cannot establish congestion.')
    base=before_config
    controlled=None
    comparison=args.get('checkpoint') or args.get('comparison')
    if args.get('checkpoint') is not None and args.get('comparison') is not None:
        return bridge.blocked('ambiguous_recovery','eda_repair_policy')
    if args.get('comparison') is None:
        changes={key:value for key,value in changes.items() if before_config.get(key)!=value}
    if 'DRC_CELL_REPLACEMENTS' in changes:
        if not comparison or comparison.get('baseline_attempt') != e.attempt:
            return bridge.blocked('cell_repair_checkpoint_required','eda_repair_policy')
        verdict = bridge.verdict or {}
        expected = []
        if verdict.get('passed') is not False or 'route_or_klayout_drc' not in verdict.get('failed_physical', ()):
            return bridge.blocked('cell_repair_evidence_required','eda_repair_policy')
        internal_drc_cells(e.work, verdict, e.config, substitutions=expected)
        if not expected or changes['DRC_CELL_REPLACEMENTS'] != expected:
            return bridge.blocked('cell_repair_evidence_required','eda_repair_policy')
        locks = read(e.work/'input/task-requirements.json').get('executionPolicy', {}).get('physical_locks', {})
        if 'ADDITIONAL_DONT_USE_CELLS' in locks:
            return bridge.blocked('library_policy_locked','eda_repair_policy')
    if supervised and comparison is None and checkpoints.available(e,changes)['checkpoints']:
        return bridge.blocked('checkpoint_selection_required','eda_repair_policy',
                            checkpoint_options=checkpoints.available(e,changes))
    if comparison is not None:
        controlled, base = _comparison_baseline(e, args, supervised, changes, comparison, base)
    if failure and failure['category'] in ('rtl_regression', 'mapped_gate_regression'):
        raise ValueError(f"{failure['category']}: {failure['instruction']} Read {failure['report']}.")
    feedback=bridge.assess_frontend_feedback()
    if feedback:
        if feedback.get('status')=='physical_only_scope_exhausted':raise ValueError('SCOPE_BLOCKED: task forbids RTL edits; inspect backend evidence or request a scope/budget change. No proof of infeasibility.')
        raise ValueError('RTL_REVISION_REQUIRED: task permits RTL edits; inspect state.frontend_feedback and revalidate a candidate with frozen requirements.')
    validate_changes(changes)
    previous_base = base
    if args.get('comparison') is None:
        base = _clock_rebuild_base(e, base, changes)
    orfs_config={**base,**changes}
    if getattr(e,'input_dir',None):
        validate_changes(changes,orfs_config)
        make_config=config_text(orfs_config,e.input_dir)
    key = json.dumps(changes, sort_keys=True)
    if not any(base.get(k)!=v for k,v in changes.items()):
        if getattr(e,'physical_only',False):
            return bridge.blocked('repair_no_change','eda_inspect')
        raise ValueError('Repair must change the effective configuration')
    proposed={**base, **changes}
    if supervised and _stale_driver_batch(e, bridge.verdict, proposed, controlled):
        return bridge.blocked('driver_checkpoint_required', 'eda_repair_policy',
                              instruction='Apply measured ELECTRICAL_UPSIZE rows on their own CTS checkpoint. '
                              'For upstream edits, re-admit the working config without stale instance rows, '
                              'use repair margins and remeasure after routing.')
    previous_configs = list(e.job.glob('attempt-*/input/config.json'))
    if any(read(file)==proposed for file in previous_configs) or (not previous_configs and key in bridge.repairs):
        if getattr(e,'physical_only',False):
            return bridge.blocked('repair_already_attempted','eda_inspect')
        raise ValueError('This effective configuration has already been tried')
    if failure and failure['category'].startswith('netlist_'):
        raise ValueError('Physical repair cannot resolve netlist verification: '+failure['report'])
    if getattr(e,'physical_only',False) and getattr(e,'input_dir',None) and 'SYNTH_MEMORY_MAX_BITS' in changes:
        measurement=memory_preflight(orfs_config,e.input_dir,make_config)
        if measurement['status']=='exceeds_limit':
            return bridge.blocked('synthesis_memory_limit','eda_repair_policy',memory=measurement)
    change_record=dict(schema=1,reason=args.get('reason') or 'structured repair requested after reviewed failure',
                       diff=changes,change_plan=change_plan(changes),hypothesis=args.get('hypothesis'),comparison=controlled)
    if base is not previous_base:
        change_record['removed_parameters'] = sorted(previous_base.keys() - base.keys())
    if supervised:
        review=model_supervision.decision(e)
        change_record['evidence_refs']=review.get('evidence',[]) if review else []
    repair_evidence=failure['report'] if failure else (e.work/'verdict.json').relative_to(e.job).as_posix()
    if args.get('evidence_refs')==[repair_evidence]:
        ref=repair_evidence
        change_record['evidence_refs']=[dict(path=ref,sha256=sha(e.job/ref))]
    try:
        if supervised:
            if controlled:
                checkpoints.restore(e,e.work,controlled,proposed,copy=False)
            model_supervision.authorize(e,action,args)
        result=e.new_attempt(changes,base_config=base,controlled_checkpoint=controlled,change_record=change_record)
    except ValueError as error:
        if str(error).startswith('TCL_PREFLIGHT:'):
            return bridge.blocked('tcl_preflight_failed', 'eda_repair_policy', error=str(error), attempt_consumed=False)
        if str(error).startswith('MODEL_REVIEW_REQUIRED'):
            return bridge.blocked('model_review_required','eda_review',error=str(error))
        if args.get('checkpoint') and str(error) == 'Checkpoint is downstream of the changed dependency' and not getattr(e,'adapter',None):
            options = checkpoints.available(e, changes)
            return bridge.blocked('incompatible_checkpoint','eda_repair_policy',{'repair_changes':changes},error=str(error),
                                recommended=options['recommended'],latest_allowed=options['latest_allowed'])
        if getattr(e,'physical_only',False):
            return bridge.blocked('invalid_repair_parameters','eda_state',error=str(error),
                                allowed_parameters=parameter_schema(), repair_observation=repair_observation(e.work))
        raise
    bridge.repairs.add(key)
    after_config=dict(getattr(e,'config',before_config))
    repair_record=dict(**change_record,attempt=result.get('attempt'),allowed_parameters=parameter_schema(),before=base,after=after_config,
                       reacceptance={'required':True,'status':'pending','next_actions':(['stage:synthesis','stage:route','review:route','stage:signoff','review:signoff','verify'] if getattr(e,'physical_only',False) else ['functional','stage:synthesis','stage:route','review:route','stage:signoff','review:signoff','verify'])})
    repairs=read(e.job/'repair-attempts.json') if (e.job/'repair-attempts.json').exists() else []
    repairs.append(repair_record); save(e.job/'repair-attempts.json',repairs)
    bridge.reviewed.clear(); bridge.functional_ok=False; bridge.functional_deferred=False; bridge.verdict=None; bridge.frontend_feedback=None
    if controlled and e.physical_stage_index>stages(e).index('route'):
        bridge.reviewed.add('route')
    return {**result,'repair':repair_record}
