"""Authorized repair, ECO and diagnostic probes for a frozen registered profile."""
import json
from hashlib import sha256

import model_supervision
from tool_runtime import read, save, sha


def restart_signoff_action(bridge, args):
    e = bridge.engine
    approved = model_supervision.decision(e) or {}
    chosen = approved.get('decision', {})
    if (
        'failure' not in bridge.reviewed
        or approved.get('used')
        or chosen.get('action') != 'restart'
    ):
        return bridge.blocked('failure_review_required', 'eda_review')
    plan = bridge.signoff_repair_options() or {'candidates': []}
    candidate_id = args.get('candidate_id') or chosen.get('candidate_id')
    candidate = next((row for row in plan['candidates'] if row['id'] == candidate_id), None)
    if (
        not candidate
        or candidate_id != chosen.get('candidate_id')
        or args.get('changes')
        or args.get('comparison')
        or args.get('checkpoint') not in (None, candidate['checkpoint'])
    ):
        return bridge.blocked(
            plan.get('blocked') or 'signoff_eco_selection_changed',
            'eda_repair_policy',
            signoffRepair=plan,
        )
    if not candidate['budget']['ready']:
        return bridge.blocked(
            'signoff_eco_budget_exhausted', 'eda_repair_policy', budget=candidate['budget']
        )
    cp = candidate['checkpoint']
    donor = e.job / f'attempt-{cp["baseline_attempt"]:02d}'
    file = donor / 'checkpoints' / (cp['checkpoint_stage'] + '.json')
    try:
        if sha(file) != candidate['checkpointSha256']:
            raise ValueError('Checkpoint changed after repair selection')
        e.adapter.validate_checkpoint(donor, read(file)['artifacts'])
        base = read(donor / 'input/config.json')
    except (OSError, ValueError, KeyError, RuntimeError) as error:
        return bridge.blocked(
            'checkpoint_incompatible', 'eda_repair_policy', checkpoint=cp, reason=str(error)
        )
    model_supervision.authorize(e, 'restart', args)
    adapter, action = candidate['adapter'], candidate['action']
    actions = base.get('adapterEcos', {})
    record = dict(
        reason=chosen['reason'],
        candidateId=candidate_id,
        acceptanceId=candidate['acceptanceId'],
        action=action,
        adapter=adapter,
        operationKey=candidate['operationKey'],
        parentAttempt=e.attempt,
        checkpoint=cp,
        checkpointSha256=candidate['checkpointSha256'],
        sourceEvidence=candidate['evidence'],
        evidence_refs=approved['evidence'],
        reviewSource=approved['source'],
        reviewModelStep=approved.get('model_step'),
    )
    result = e.new_attempt(
        {'adapterEcos': {**actions, adapter: [*actions.get(adapter, []), action]}},
        base_config=base,
        controlled_checkpoint=cp,
        change_record=record,
    )
    bridge.reviewed.clear()
    bridge.verdict = None
    bridge.frontend_feedback = None
    return {**result, 'repair': record}


def repair(bridge, action, args, supervised):
    e = bridge.engine
    if action in ('restart', 'route_probe'):
        requirements = read(e.work / 'input/task-requirements.json')
        locks = requirements.get('executionPolicy', {}).get('physical_locks', {})
        if set(args.get('changes') or args.get('parameters') or {}) & set(locks):
            return bridge.blocked('frozen_task_parameter', 'eda_repair_policy')
    if action == 'route_probe' and e.adapter.route_probe_adapter():
        adapter = e.adapter.route_probe_adapter()
        checkpoint = args.get('checkpoint')
        if checkpoint != {'baseline_attempt': e.attempt, 'checkpoint_stage': 'cts'}:
            return bridge.blocked('checkpoint_incompatible', 'eda_repair_policy')
        changes = args.get('parameters', {})
        rules = e.adapter.repair_parameters()
        if any(rules.get(k, {}).get('adapter') != adapter for k in changes):
            return bridge.blocked('invalid_repair_parameters', 'eda_repair_policy')
        values, _ = e.adapter.plan_repair(e, changes)
        file = e.work / 'checkpoints/cts.json'
        if not file.is_file():
            return bridge.blocked('checkpoint_incompatible', 'eda_repair_policy')
        key = sha256(json.dumps([sha(file), values], sort_keys=True).encode()).hexdigest()
        receipt = e.work / 'route-probes' / key / 'receipt.json'
        if receipt.exists():
            return {**read(receipt), 'reused': True}
        model_supervision.authorize(e, action, args)
        import time

        with e.adapter.execution(e.job):
            step, _ = e.adapter.invoke(
                e,
                'route_probe',
                adapter,
                key,
                read(file)['artifacts'],
                time.monotonic() + min(600, e.timeout),
                values.get(adapter, {}),
            )
        result = dict(
            returncode=step['returncode'],
            passed=step['returncode'] == 0,
            metrics=step.get('metrics', []),
            diagnostic=step.get('diagnostic'),
            checkpoint_sha256=sha(file),
            checkpoint=checkpoint,
            status='completed' if step['returncode']==0 else 'failed',
            changes=changes,
            receipt=receipt.relative_to(e.job).as_posix(),
        )
        save(receipt, result)
        return result
    if (
        supervised
        and action == 'restart'
        and e.adapter.repair_actions()
        and bridge.verdict
    ):
        return restart_signoff_action(bridge, args)
    if action == 'restart' and e.adapter.repair_parameters():
        if (
            not supervised
            or 'failure' not in bridge.reviewed
            or not (e.failed or bridge.verdict and not bridge.verdict['passed'])
        ):
            return bridge.blocked('failure_review_required', 'eda_review')
        changes = args.get('changes') or {}
        try:
            values, prefix = e.adapter.plan_repair(e, changes)
        except ValueError as error:
            return bridge.blocked(
                'invalid_repair_parameters', 'eda_repair_policy', reason=str(error)
            )
        proposed = {**e.config, 'adapterParameters': values}
        if not changes or any(
            read(file) == proposed for file in e.job.glob('attempt-*/input/config.json')
        ):
            return bridge.blocked('repair_already_attempted', 'eda_repair_policy')
        if e.max_attempts is not None and e.attempt >= e.max_attempts:
            return bridge.blocked('budget_exhausted', 'eda_repair_policy')
        cp = args.get('checkpoint')
        approved = model_supervision.decision(e)
        eco = bridge.signoff_repair_options()
        candidate = None
        if eco is not None:
            chosen = (approved or {}).get('decision', {})
            chosen_id = chosen.get('candidate_id')
            candidate = next((row for row in eco['candidates'] if row['id'] == chosen_id), None)
            if (
                not candidate
                or chosen.get('action') != 'restart'
                or args.get('candidate_id', chosen_id) not in (None, chosen_id)
                or candidate['changes'] != changes
                or (cp is not None and cp != candidate['checkpoint'])
            ):
                return bridge.blocked(
                    eco.get('blocked') or 'signoff_eco_selection_changed',
                    'eda_repair_policy',
                    signoffRepair=eco,
                )
            if not candidate['budget']['ready']:
                return bridge.blocked(
                    'signoff_eco_budget_exhausted',
                    'eda_repair_policy',
                    budget=candidate['budget'],
                )
            cp = candidate['checkpoint']
        if cp and (
            cp.get('baseline_attempt') != e.attempt or cp.get('checkpoint_stage') not in prefix
        ):
            return bridge.blocked('checkpoint_incompatible', 'eda_repair_policy')
        if args.get('comparison'):
            return bridge.blocked('unsupported_adapter_capability', 'eda_repair_policy')
        if not cp:
            for stage in reversed(prefix):
                file = e.work / 'checkpoints' / (stage + '.json')
                if file.exists():
                    try:
                        e.adapter.validate_checkpoint(e.work, read(file)['artifacts'])
                    except (ValueError, FileNotFoundError):
                        continue
                    cp = {'baseline_attempt': e.attempt, 'checkpoint_stage': stage}
                    break
        if cp:
            try:
                e.adapter.validate_checkpoint(
                    e.work,
                    read(e.work / 'checkpoints' / (cp['checkpoint_stage'] + '.json'))[
                        'artifacts'
                    ],
                )
            except (OSError, ValueError, KeyError, RuntimeError) as error:
                return bridge.blocked(
                    'checkpoint_incompatible',
                    'eda_repair_policy',
                    checkpoint=cp,
                    reason=str(error),
                )
        model_supervision.authorize(e, action, args)
        record = {
            'reason': approved['decision']['reason'] if candidate else args.get('reason'),
            'diff': changes,
            'evidence_refs': approved['evidence'],
            'checkpoint': cp,
            **(
                {
                    'candidateId': candidate['id'],
                    'acceptanceId': candidate['acceptanceId'],
                    'parentAttempt': e.attempt,
                    'checkpointSha256': candidate['checkpointSha256'],
                    'sourceEvidence': candidate['evidence'],
                    'reviewSource': approved['source'],
                    'reviewModelStep': approved.get('model_step'),
                }
                if candidate
                else {}
            ),
        }
        result = e.new_attempt(
            {'adapterParameters': values}, controlled_checkpoint=cp, change_record=record
        )
        bridge.reviewed.clear()
        bridge.verdict = None
        bridge.frontend_feedback = None
        return {**result, 'repair': record}
    if action == 'repair_options':
        return {'signoffRepair': bridge.signoff_repair_options()}
    return bridge.blocked('unsupported_adapter_capability', 'eda_state')
