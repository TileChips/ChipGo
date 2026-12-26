"""Deterministic next action for one existing run; never creates runs or budgets."""
DEFAULT_PLAN = ['Run frozen RTL reference tests', 'Synthesize and check executed constraints',
                'Route and review current reports', 'Sign off all corners and estimate power',
                'Independently verify the final netlist and deliver evidence']


PHYSICAL_PLAN = ['Synthesize and admit executed constraints', 'Check floorplan, pin capacity and placement',
                 'Route and review physical evidence', 'Check extracted STA and finish physical signoff',
                 'Independently verify physical evidence and deliver artifacts']


def next_action(state):
    verdict=state.get('current_verdict') or {}
    if verdict.get('passed') is True:
        return None
    if state.get('failed') or verdict.get('passed') is False:
        if 'failure' not in state.get('reviewed',[]):
            return dict(action='review',arguments={'phase':'failure','automatic':True})
        if state.get('automatic_repair'):
            return dict(action='restart',arguments=state['automatic_repair'])
        failure = state.get('stage_failure')
        if failure:
            return dict(action='inspect', arguments={}, blocked=True, reason=failure['error'])
        recovery=state.get('recovery',{})
        if recovery.get('status')=='budget_exhausted':
            reason='Attempt budget exhausted; inspect recorded checks and attempts'
        else:
            reason='No further automatic candidate matches the current evidence; inspect the failed checks and evaluate a distinct repair'
        return dict(action='inspect', arguments={}, blocked=True, reason=reason,
                    failures=verdict.get('failures',[]),attempts_used=recovery.get('attempts_used'),
                    attempt_limit=recovery.get('run_attempt_limit'))
    physical = state.get('verificationPolicy') == 'physical-signoff'
    if not state.get('plan'):
        return dict(action='plan', arguments={'steps':PHYSICAL_PLAN if physical else DEFAULT_PLAN})
    if not physical and not state.get('functional_pass') and not state.get('functional_deferred'):
        return dict(action='functional', arguments={})
    stage = state.get('stage_index', 0)
    reviewed = state.get('reviewed', [])
    if stage < 2:
        if physical:
            from flow_contract import STAGES, LEGACY
            PHYSICAL_STAGES = STAGES if state.get("flowSchema")==2 else LEGACY
            return dict(action='stage',arguments={'name':PHYSICAL_STAGES[state.get('physical_stage_index',0)],'single':True})
        return dict(action='stage', arguments={'name':['synthesis','route'][stage]})
    if 'route' not in reviewed:
        return dict(action='review', arguments={'phase':'route','automatic':True})
    if stage == 2:
        name='extracted_sta' if physical and state.get('physical_stage_index',0)==(5 if state.get('flowSchema')==2 else 4) else 'signoff'
        return dict(action='stage', arguments={'name':name,'single':physical})
    if state.get('requires_power', True) and not state.get('power'):
        return dict(action='power', arguments={})
    if 'signoff' not in reviewed:
        return dict(action='review', arguments={'phase':'signoff','automatic':True})
    return dict(action='verify', arguments={})
