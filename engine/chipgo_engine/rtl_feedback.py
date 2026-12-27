"""Backend-to-RTL handoff. Evidence is immutable; the model owns RTL edits."""
import re
from fnmatch import fnmatch
from tool_runtime import read, sha


TIMING_PREFIXES=('timing__setup', 'timing__hold', 'design__max_slew', 'design__max_cap')


def structural_roots(verdict):
    roots={}
    for check in (verdict.get('electrical_diagnosis') or {}).get('checks',[]):
        nets={n['net']:n for n in check.get('nets',[])}
        for trace in check.get('source_traces',[]):
            net=nets.get(trace['net'],{})
            if trace['status'] not in ('terminal_net','logic_boundary') or net.get('endpoints',0)<32:
                continue
            root=trace['root_net']
            roots.setdefault(root,[]).append(dict(metric=check['metric'],corner=check['corner'],
                net=trace['net'],endpoints=net['endpoints'],violating_pins=net['violating_pins'],
                trace=trace,evidence=check.get('evidence')))
    return roots


def frontend_feedback(engine, verdict, repair_available):
    """Escalate persistent structural failures or exhausted physical hypotheses.

    Missing/failed functional or physical checks are not evidence of poor RTL
    timing architecture. Never turn a tool crash into a frontend diagnosis.
    """
    if not verdict or verdict.get('passed') is not False or verdict.get('functional_pass') is not True or verdict.get('physical_pass') is not True or verdict.get('problems'):
        return None
    if (verdict.get('timing_diagnosis') or {}).get('reset_release_review_required'):
        # No automatic RTL handoff from an unresolved interface/reset contract.
        return None
    failed=verdict.get('failed_timing') or []
    if not failed or any(not k.startswith(TIMING_PREFIXES) for k in failed): return None
    roots=structural_roots(verdict)
    previous=[]; persistent=set()
    for path in sorted(engine.job.glob('attempt-*/verdict.json')):
        if path.parent.name>=engine.work.name: continue
        old=read(path)
        previous.append(dict(attempt=path.parent.name,failed_timing=old.get('failed_timing',[]),
                             evidence=dict(path=path.relative_to(engine.job).as_posix(),sha256=sha(path))))
        persistent.update(set(roots)&set(structural_roots(old)))
    exhausted=engine.attempt>=(getattr(engine,'max_attempts',None) or 3)
    manifest=read(engine.job/'manifest.json') if (engine.job/'manifest.json').is_file() else {}
    physical_only=(manifest.get('task') or {}).get('executionPolicy',{}).get('mode')=='physical-only'
    # A repeated structural symptom alone cannot block remaining legal backend repairs.
    if repair_available and not exhausted and (physical_only or not persistent): return None
    reason=('persistent_high_fanout_source' if persistent else
            'physical_attempt_budget_exhausted' if exhausted else 'no_admitted_physical_hypothesis')
    source_refs=[]; rtl_hashes={}
    # Only frozen RTL and its transitive HDL includes, not testbench/config changes.
    lock=engine.work/'input-lock.json'
    inputs=read(lock) if lock.is_file() else {}
    config=getattr(engine,'config',{})
    listed=config.get('VERILOG_FILES',[])
    if isinstance(listed,str): listed=[listed]
    patterns=[p[5:].replace('\\','/') for p in listed if isinstance(p,str) and p.startswith('dir::')]
    files={p for p in inputs if any(fnmatch(p.replace('\\','/'),pattern) for pattern in patterns)}
    files.update(p for p in inputs if p.endswith(('.vh','.svh')) and not p.startswith(('verification/','_acceptance/')))
    for rel in sorted(files):
        file=(engine.work/'input'/rel).resolve()
        if not file.is_relative_to((engine.work/'input').resolve()) or not file.is_file(): continue
        rtl_hashes[rel]=sha(file)
        for index,line in enumerate(file.read_text(encoding='utf-8',errors='replace').splitlines(),1):
            matches=[root for root in roots if re.fullmatch(r'[A-Za-z_][\w$]*',root) and re.search(r'(?<![\w$])'+re.escape(root)+r'(?![\w$])',line)]
            if matches and len(source_refs)<32:
                source_refs.append(dict(path=rel,line=index,signals=matches,text=line.strip()[:200],sha256=rtl_hashes[rel],
                                        confidence='name_match_requires_semantic_review'))
    references=[]
    for name in ('verdict.json','input-lock.json','harness-review-failure.json'):
        path=engine.work/name
        if path.is_file(): references.append(dict(path=path.relative_to(engine.job).as_posix(),sha256=sha(path)))
    return dict(schema=1,status='physical_only_scope_exhausted' if physical_only else 'rtl_revision_required',reason=reason,run=engine.job.name,attempt=engine.attempt,
        rtl_edit_authorized=not physical_only,proof_of_infeasibility=False,
        requirement_hash=(manifest.get('task') or {}).get('requirementHash'),rtl_hashes=rtl_hashes,
        failed_timing=failed,structural_sources=roots,persistent_sources=sorted(persistent),
        netlist_evidence=(verdict.get('artifacts') or {}).get('nl'),
        rtl_search_locations=source_refs,previous_attempts=previous,evidence=references,
        diagnosis_limit='Netlist buffer connectivity is measured; RTL name matches are hypotheses. Inspect logic and timing paths before editing.',
        next_action='Read the cited reports and record a causal hypothesis. Only with existing RTL-edit authorization, edit the task working copy, run the frozen functional tests, then eda_restart(design, reason, autonomous=true) to re-admit the candidate.',
        optimization_guidance=[
            'High fanout: inspect reset/enable/broadcast logic and load distribution. Consider local control or validity masks only if reset-visible behavior, stale-data masking and protocol remain identical. Do not remove reset blindly.',
            'Setup: inspect launch/capture paths, cell versus wire delay, arithmetic widths, mux depth and sharing. Restructure combinational logic within the original latency; adding externally visible cycles needs user-authorized requirements.',
            'Hold: inspect short data paths and clock skew before choosing RTL changes; do not add artificial RTL delay chains or modify the clock/SDC.',
            'Retain the previous candidate and compare same-contract results. A timing gain is not a PPA gain if area/power regress beyond the task objective.'],
        invariants=['requirements','interface and cycle latency','clock and SDC','frozen oracle and vectors','all signoff checks'],
        revalidation=['RTL functional','synthesis and mapped gate functional','route','all-corner extracted STA','DRC/LVS/antenna','post-route power','independent verification'])
