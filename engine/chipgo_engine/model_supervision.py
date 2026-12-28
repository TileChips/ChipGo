"""Evidence-bound decisions for one-step physical execution."""
from controller_runtime import ACTION_PROVENANCE
from tool_runtime import read, save, sha
from pathlib import Path
from flow_contract import stages
from file_lock import exclusive_lock

STAGES = ('synthesis','floorplan','placement','route','extracted_sta','signoff','verify')
EXECUTION_ACTIONS = ('stage','verify','power','restart','route_probe')
DEFAULT_AUTOPILOT_ACTIONS = 100


def enabled(engine):
    file=engine.job/'desktop-task.json'
    return file.is_file() and read(file).get('model_supervised') is True


def generation(engine):
    files=[engine.work/'input-lock.json']
    files.extend(engine.work.glob('*-execution.json'))
    files.extend(engine.work.glob('route-probes/*/receipt.json'))
    files.extend(engine.work.glob('explorations/*/receipt.json'))
    if (engine.work/'verdict.json').is_file():
        files.append(engine.work/'verdict.json')
    return {file.relative_to(engine.job).as_posix():sha(file) for file in sorted(files)}


def decision(engine):
    file=engine.work/'model-decision.json'
    return read(file) if file.is_file() else None


def decision_origin(origin):
    source = origin.get('source')
    if source == 'model' and origin.get('model_step'):
        return source
    if source == 'external-api' and origin.get('request_id'):
        return source
    raise ValueError('A model step or authenticated external API request is required')


def review(engine, args):
    phase=args.get('phase')
    if phase not in (*stages(engine),'verify','input','failure'):
        raise ValueError('Unknown model review phase')
    findings=args.get('findings')
    chosen=args.get('decision')
    refs=args.get('evidence_refs')
    if not isinstance(findings,str) or not findings.strip() or not isinstance(chosen,dict):
        raise ValueError('Model findings and decision {action, stage?, reason} are required')
    if chosen.get('action') not in (*EXECUTION_ACTIONS,'finish','terminate','inspect') or not chosen.get('reason'):
        raise ValueError('Choose an action and give an evidence-backed reason')
    for key in ('target','observation','counterevidence','capability_gap'):
        if key in chosen and (not isinstance(chosen[key],str) or not chosen[key].strip() or len(chosen[key])>1600):
            raise ValueError('Expected a concise diagnosis for '+key)
    if getattr(engine,'adapter',None) and (chosen['action']=='power' or chosen['action']=='route_probe' and not engine.adapter.route_probe_adapter() or chosen['action']=='restart' and not (engine.adapter.repair_parameters() or engine.adapter.repair_actions())):
        raise ValueError('Action unsupported by this flow profile: '+chosen['action'])
    if chosen['action']=='stage' and chosen.get('stage') not in stages(engine):
        raise ValueError('Choose one implementation stage')
    if chosen['action']=='finish' and not ((engine.work/'verdict.json').is_file() and
                                         read(engine.work/'verdict.json').get('passed') is True):
        raise ValueError('A complete independent PASS is required to finish')
    if chosen['action']=='terminate' and not (engine.failed or (engine.work/'verdict.json').is_file()):
        raise ValueError('Termination requires an actual failure receipt or independent verdict')
    expected='input' if engine.physical_stage_index==0 else stages(engine)[engine.physical_stage_index-1]
    if (engine.work/'verdict.json').is_file():expected='verify'
    if phase not in (expected,'failure'):
        raise ValueError('Review the current completed phase: '+expected)
    max_refs = 32 if phase == 'failure' and getattr(engine, 'adapter', None) and engine.adapter.repair_actions() else 6
    if not isinstance(refs,list) or not 1<=len(refs)<=max_refs:
        raise ValueError(f'Provide 1–{max_refs} current-attempt receipts in top-level evidence_refs, outside decision')
    report_refs=[]
    for ref in refs:
        target=(engine.job/ref).resolve()
        if not target.is_relative_to(engine.work) or not target.is_file():
            raise ValueError('Review requires current-attempt evidence')
        report_refs.append(dict(path=ref,sha256=sha(target)))
    origin=ACTION_PROVENANCE.get()
    source=decision_origin(origin)
    prior=decision(engine)
    if (source=='model' and prior and prior.get('used') and
            prior.get('model_step')==origin['model_step']):
        raise ValueError('Read the completed action in a new model step before reviewing it')
    result=dict(phase=phase,findings=findings,decision=chosen,evidence=report_refs,
                generation=generation(engine),model_step=origin['model_step'] if source=='model' else None,used=False,
                attempt=engine.attempt,source=source)
    if source=='external-api':
        result['review_request_id']=origin['request_id']
    save(engine.work/'model-decision.json',result)
    save(engine.work/('harness-review-'+phase+'.json'),result)
    return result


def require_review(engine, action, args):
    receipt=decision(engine)
    if not receipt or receipt.get('used'):
        raise ValueError('MODEL_REVIEW_REQUIRED: read current receipts and call eda_review with a decision')
    if receipt['generation']!=generation(engine):
        raise ValueError('MODEL_REVIEW_STALE: execution evidence changed')
    for ref in receipt['evidence']:
        if sha(engine.job/ref['path'])!=ref['sha256']:
            raise ValueError('MODEL_REVIEW_STALE: cited evidence changed')
    selected=receipt['decision']
    if action == 'route_probe' and ('exploration' in selected or 'exploration' in args):
        if ('exploration' not in selected or 'exploration' not in args or
                selected['exploration'] != args['exploration'] or selected.get('checkpoint') != args.get('checkpoint')):
            raise ValueError('MODEL_DECISION_MISMATCH: review the exact checkpoint and exploration plan')
    if selected['action']!=action or action=='stage' and selected.get('stage')!=args.get('name'):
        raise ValueError('MODEL_DECISION_MISMATCH: action differs from the reviewed decision')
    origin=ACTION_PROVENANCE.get()
    source=decision_origin(origin)
    if source!=receipt['source']:
        raise ValueError('Submit a fresh review from the execution source')
    if source=='external-api' and origin['request_id']==receipt['review_request_id']:
        raise ValueError('Send a separate API request to execute the reviewed action')
    if action=='stage' and (engine.failed or engine.physical_stage_index>=len(stages(engine)) or
                            stages(engine)[engine.physical_stage_index]!=args.get('name')):
        raise ValueError('Stage is not ready')
    if action in ('power','verify') and (engine.failed or engine.physical_stage_index!=len(stages(engine))):
        raise ValueError('Final implementation is not ready')
    return receipt


def authorize(engine, action, args, *, units=1):
    receipt = require_review(engine, action, args)
    origin = ACTION_PROVENANCE.get()
    spec=read(engine.job/'desktop-task.json')
    directory=(spec.get('taskCost') or {}).get('directory')
    budget_file=Path(directory)/'execution-actions.json' if directory else engine.job/'model-action-budget.json'
    budget_file.parent.mkdir(parents=True,exist_ok=True)
    request=origin.get('request_id')
    limit=spec.get('autopilot_actions',DEFAULT_AUTOPILOT_ACTIONS)
    with exclusive_lock(budget_file.with_suffix('.lock')):
        budget=read(budget_file) if budget_file.is_file() else dict(used=0,requests=[])
        if budget['used'] + units > limit:
            raise ValueError('action_budget_exhausted: persisted task execution limit reached')
        if request in budget['requests']:
            raise ValueError('Execution request already consumed')
        budget['used']+=units
        budget['requests'].append(request)
        save(budget_file,budget)
        if directory:save(engine.job/'model-action-budget.json',dict(budget,scope='task-version',source=str(budget_file)))
    receipt['used']=True
    receipt['execution_request']=request
    save(engine.work/'model-decision.json',receipt)
