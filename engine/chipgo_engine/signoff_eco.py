"""Evidence and bounded repair plans for an independent script-flow verdict."""

import json
from hashlib import sha256
from pathlib import Path

from tool_runtime import read, sha
from flow_contract import STAGES
from signoff_protocol import observations, pinned_file
from legacy_signoff import findings
from model_supervision import DEFAULT_AUTOPILOT_ACTIONS
from task_cost import effective_budget, phase


def action_budget(engine):
    spec_file = engine.job / 'desktop-task.json'
    spec = read(spec_file) if spec_file.exists() else {}
    directory = (spec.get('taskCost') or {}).get('directory')
    ledger = Path(directory) / 'execution-actions.json' if directory else engine.job / 'model-action-budget.json'
    used = read(ledger).get('used', 0) if ledger.is_file() else 0
    return max(0, spec.get('autopilot_actions', DEFAULT_AUTOPILOT_ACTIONS) - used)


def recheck_budget(engine, first_stage):
    stage_specs = engine.adapter.profile['adapters']
    names = engine.adapter.profile['stages']
    steps = (*STAGES[STAGES.index(first_stage):], 'verify')
    remaining_actions = action_budget(engine)
    required = {'work': 0, 'delivery': 0}
    hours = {'work': 0, 'delivery': 0}
    limits = {}
    stage_minima = {}
    for kind, stages in (('work', STAGES[:-1]), ('delivery', ('signoff', 'verify'))):
        with phase('delivery' if kind == 'delivery' else 'recovery'):
            limits[kind] = effective_budget(1, engine.timeout)
        for stage in (s for s in steps if s in stages):
            adapters = names[stage] if stage != 'verify' else [engine.adapter.profile['verifier']]
            stage_minima[stage] = 0
            for key in adapters:
                count = max(1, stage_specs[key].get('minimumSeconds', 1))
                stage_minima[stage] += count
                required[kind] += count
                hours[kind] += count * stage_specs[key].get('cores', 1) / 3600
    enough = remaining_actions >= len(steps) + 1 and all(
        seconds <= engine.timeout for seconds in stage_minima.values()
    )
    for kind in required:
        wall = limits[kind]['remainingWallSeconds']
        cores = limits[kind]['remainingCoreHours']
        seconds = required[kind] + (required['work'] if kind == 'delivery' else 0)
        core_hours = hours[kind] + (hours['work'] if kind == 'delivery' else 0)
        enough = enough and (wall is None or wall >= seconds) and (cores is None or cores >= core_hours)
    attempts = None if engine.max_attempts is None else max(0, engine.max_attempts - engine.attempt)
    return dict(ready=bool(enough and attempts != 0), remainingAttempts=attempts,
                remainingActions=remaining_actions, requiredActions=len(steps) + 1,
                minimumSeconds=required, stageMinimumSeconds=stage_minima, limits=limits)


def bound_verdict(engine, expected):
    verdict_file = engine.work / 'verdict.json'
    verdict = read(verdict_file)
    if verdict != expected or verdict.get('result_status') != 'FAIL' or not verdict.get('acceptance_id'):
        raise ValueError('Independent failure changed')
    receipt = pinned_file(engine.work, verdict['verification_receipt'], verdict['verification_sha256'])
    verification = read(receipt)
    handoffs = read(engine.work / 'handoffs.json')
    delivery = read(engine.work / 'signoff-execution.json')
    hashes = {role: row['sha256'] for role, row in handoffs.items()}
    if (delivery.get('passed') is not True or delivery.get('handoffs') != handoffs
            or verification.get('artifactHashes') != hashes
            or verification.get('inputManifestSha256') != sha(engine.work/'input-lock.json')):
        raise ValueError('Verifier input or delivery identity changed')
    roles = engine.adapter.profile['adapters'][engine.adapter.profile['verifier']]['inputs']
    if not roles.keys() <= verdict['artifacts'].keys():
        raise ValueError('Incomplete local verifier delivery')
    for role, row in verdict['artifacts'].items():
        if hashes.get(role) != row['sha256'] or handoffs[role]['path'] != row['path']:
            raise ValueError('Verdict artifact changed')
        pinned_file(engine.work, row['path'], row['sha256'])
    for name, row in verdict['checks'].items():
        checked = verification['checks'].get(name, {})
        if row.get('accepted') is not None and (
            any(row.get(key) != checked.get(key) for key in ('sha256', 'passed', 'slackNs', 'violations'))
            or (receipt.parent / checked['report']).resolve() != (engine.work / row['report']).resolve()
        ):
            raise ValueError('Verifier measurement changed: '+name)
    if verdict.get('evidenceSchema') == 1:
        def source(relative, digest):
            file = (receipt.parent / relative).resolve()
            if Path(relative).is_absolute() or not file.is_relative_to(receipt.parent):
                raise ValueError('Observation is outside the verifier work directory')
            return file.relative_to(engine.work).as_posix()

        normalized = observations(verification, source, engine.adapter.profile['technology']['corners'])
        if normalized != verdict['observations']:
            raise ValueError('Verifier observations changed')
    return verdict


def targeted_options(engine, verdict, actions):
    prefix = engine.work.relative_to(engine.job).as_posix()
    ref = {'path': prefix + '/verdict.json', 'sha256': sha(engine.work / 'verdict.json')}
    candidates, unavailable = [], []
    sealed_rows = []
    report_validity = {}
    stale_checks = set()
    for row in verdict['observations']:
        if verdict['checks'][row['check']]['accepted'] is not False:
            continue
        identity = (row['report'], row['sha256'])
        if identity not in report_validity:
            try:
                pinned_file(engine.work, *identity)
                report_validity[identity] = True
            except (OSError, ValueError):
                report_validity[identity] = False
        if not report_validity[identity]:
            stale_checks.add(row['check'])
            continue
        sealed_rows.append(row)
    unavailable.extend({'check': check, 'reason': 'signoff_observation_changed'} for check in sorted(stale_checks))

    attempts = sorted(engine.job.glob('attempt-*/input/config.json'))
    change_records = (file.parent.parent / 'attempt-change.json' for file in attempts)
    tried = {read(file).get('operationKey') for file in change_records if file.is_file()}
    budgets = {}
    for key, rule in actions.items():
        relevant = [row for row in sealed_rows if row['kind'] == rule['trigger']]
        matching = [row for row in relevant if set(rule['requires']) <= row['target'].keys()]
        if not matching:
            if relevant:
                unavailable.append({'action': key, 'reason': 'missing_repair_target'})
            continue
        # Multiple markers may name one target. Keep one record for each target.
        matched = {}
        for row in matching:
            target = {name: row['target'][name] for name in rule['requires']}
            matched.setdefault(json.dumps(target, sort_keys=True), (target, row))
        sources = {ref['path']: ref}
        targets = []
        for target, row in matched.values():
            path = prefix + '/' + row['report']
            if len(sources) >= 6 and path not in sources:
                continue
            sources[path] = {'path': path, 'sha256': row['sha256']}
            targets.append(target)
            if len(targets) == rule['maxTargets']:
                break
        stage_index = STAGES.index(rule['stage'])
        stage = STAGES[stage_index - 1]
        attempt = 1 if rule.get('branch') == 'baseline' else engine.attempt
        baseline = engine.job / f'attempt-{attempt:02d}'
        file = baseline / 'checkpoints' / (stage + '.json')
        if not file.is_file():
            unavailable.append({'action': key, 'reason': 'required_checkpoint_missing', 'stage': stage})
            continue
        try:
            checkpoint_hash = sha(file)
            base_config = read(baseline / 'input/config.json')
            checkpoint_signature = {role: row['sha256'] for role, row in read(file)['artifacts'].items()}
        except (OSError, ValueError, KeyError):
            unavailable.append({'action': key, 'reason': 'checkpoint_incompatible', 'stage': stage})
            continue
        action = {'id': key, 'targets': targets}
        adapter = rule['adapter']
        applied = base_config.get('adapterEcos', {}).get(adapter, [])
        if action in applied:
            unavailable.append({'action': key, 'reason': 'repair_already_applied'})
            continue
        effective_actions = {**base_config.get('adapterEcos', {}), adapter: [*applied, action]}
        identity = [stage, checkpoint_signature, base_config.get('adapterParameters', {}), effective_actions]
        operation_key = sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
        if operation_key in tried:
            unavailable.append({'action': key, 'reason': 'repair_already_attempted'})
            continue
        checkpoint = {'baseline_attempt': attempt, 'checkpoint_stage': stage}
        ident = [verdict['acceptance_id'], checkpoint, checkpoint_hash, list(sources.values()), operation_key]
        if stage not in budgets:
            budgets[stage] = recheck_budget(engine, rule['stage'])
        candidates.append(dict(id=sha256(json.dumps(ident, sort_keys=True).encode()).hexdigest()[:24],
                               acceptanceId=verdict['acceptance_id'], action=action, adapter=adapter,
                               operationKey=operation_key, changes={}, checkpoint=checkpoint,
                               checkpointSha256=checkpoint_hash, evidence=list(sources.values()),
                               budget=budgets[stage], recheck=STAGES[stage_index:] + ('verify',)))
    unresolved = [key for key, row in verdict['checks'].items() if row.get('accepted') is not True]
    missing = [key for key in unresolved if not any(row['check'] == key for row in sealed_rows)]
    supported = {rule['trigger'] for rule in actions.values()}
    unavailable.extend({'kind': kind, 'reason': 'capability_unregistered'}
                       for kind in sorted({row['kind'] for row in sealed_rows} - supported))
    return dict(candidates=candidates, unavailable=unavailable, acceptanceId=verdict['acceptance_id'],
                unresolvedChecks=unresolved, unavailableEvidence=missing,
                observations=sealed_rows[:12], observationCount=len(sealed_rows))


def options(engine, expected):
    rules = engine.adapter.repair_parameters()
    actions = engine.adapter.repair_actions()
    portable = expected.get('evidenceSchema') == 1
    if expected.get('result_status') != 'FAIL' or not (portable or actions or any(rule.get('ecoTrigger') for rule in rules.values())):
        return None
    try:
        verdict = bound_verdict(engine, expected)
        if actions or portable:
            if verdict.get('evidenceSchema') != 1:
                raise ValueError('Missing structured verifier observations')
            return targeted_options(engine, verdict, actions)
        facts = findings(engine.work, verdict)
    except (OSError, ValueError, KeyError, TypeError) as error:
        return {'candidates': [], 'blocked': 'signoff_evidence_unavailable', 'detail': str(error)}
    prefix = engine.work.relative_to(engine.job).as_posix()

    def to_ref(fact):
        return {'path': prefix + '/' + fact['path'], 'sha256': fact['sha256']}

    verdict_ref = {'path': prefix + '/verdict.json', 'sha256': sha(engine.work / 'verdict.json')}
    triggers = {}
    for path in facts.get('hold', {}).get('paths', []):
        triggers[path['kind']] = {**to_ref(facts['hold']), 'line': path['line']}
    if facts.get('antenna', {}).get('rules'):
        triggers['antenna'] = to_ref(facts['antenna'])
    locks = read(engine.work / 'input/task-requirements.json').get('executionPolicy', {}).get('physical_locks', {})
    prior = [read(file) for file in engine.job.glob('attempt-*/input/config.json')]
    candidates = []
    unavailable = []
    singles = []
    for key, rule in rules.items():
        if rule.get('ecoTrigger') not in triggers:
            continue
        change = {key: rule['ecoValue']}
        if key in locks:
            unavailable.append({'changes': change, 'reason': 'frozen_task_parameter'})
        elif engine.config.get('adapterParameters', {}).get(rule['adapter'], {}).get(key) == rule['ecoValue']:
            unavailable.append({'changes': change, 'reason': 'repair_already_applied'})
        else:
            singles.append(change)
    combined = [{key: value for change in singles for key, value in change.items()}] if len(singles) > 1 else []
    budgets = {}
    combinations = combined + singles
    for changes in combinations:
        values, compatible = engine.adapter.plan_repair(engine, changes)
        if {**engine.config, 'adapterParameters': values} in prior:
            unavailable.append({'changes': changes, 'reason': 'repair_already_attempted'})
            continue
        stage = compatible[-1] if compatible else None
        if stage is None or not (engine.work / 'checkpoints' / (stage + '.json')).is_file():
            unavailable.append({'changes': changes, 'reason': 'required_checkpoint_missing', 'stage': stage})
            continue
        checkpoint = {'baseline_attempt': engine.attempt, 'checkpoint_stage': stage}
        checkpoint_hash = sha(engine.work / 'checkpoints' / (stage + '.json'))
        recheck = STAGES[STAGES.index(stage) + 1:] + ('verify',)
        source = [verdict_ref] + [triggers[rules[key]['ecoTrigger']] for key in changes]
        identity = [verdict['acceptance_id'], checkpoint_hash, source, changes]
        identifier = sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()[:24]
        if stage not in budgets:
            budgets[stage] = recheck_budget(engine, recheck[0])
        candidates.append({
            'id': identifier, 'acceptanceId': verdict['acceptance_id'], 'changes': changes,
            'checkpoint': checkpoint, 'checkpointSha256': checkpoint_hash, 'evidence': source,
            'budget': budgets[stage], 'recheck': recheck,
        })
    missing = [key for key in ('hold', 'antenna', 'lvs')
               if verdict['checks'].get(key, {}).get('accepted') is not True and key not in facts]
    return {'candidates':candidates, 'unavailable':unavailable, 'observations':facts, 'acceptanceId':verdict['acceptance_id'],
            'unavailableEvidence': missing,
            'unresolvedChecks':[key for key in ('lvs','hold','antenna','drc','setup','electrical')
                                if verdict['checks'].get(key,{}).get('accepted') is not True]}
