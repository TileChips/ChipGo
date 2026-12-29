"""Independent check of the selected built-in ORFS profile's exact outputs."""
import argparse
import math
import os
import re
import time
import uuid
import xml.etree.ElementTree as ET
from collections import Counter
from pathlib import Path
from acceptance import publish_acceptance
from benchmark_spec import status as result_status
from toolchain import OPENROAD, KLAYOUT, ROUTE_REPORT
from common import HERE, IMAGE, LIBRARY, PLATFORM, PLATFORM_DIR, PINS, TECHNOLOGY, capture_stage_commands, command, docker, read, save, sha
from constraint_checks import primary_clock_matches
from design_boundary import measured_die_area, mapped_ports
from engineering import physical_contract_check, verification_scope
from file_lock import exclusive_lock
from checkpoints import verify_reuse
from functional import verify as simulate
from lvs_check import check_lvs, diagnose_lvs
from platform_assets import unpack_rules
from parallel_drc import GROUP_GENERATOR, group_plan, well_review_result
from resources import drc_policy, resource_policy
from physical_checks import (
    PhysicalChecks, antenna_check, electrical_checks, repeated_verification, signoff_budget, verifier_identity,
)
from physical_repair import measured_repairs
from orfs_flow import ARTIFACTS, METRICS_SCHEMA, check_image, read_flow_metrics, lvs_mode, macro_view_paths, output_path, verified_inputs, verified_lef
from verification_admission import physical_only


WELL_REPORTS = ('well-unsplit.drc','well-unsplit.lyrdb','well-geometry.json','well-review.json')
LVS_SKIPS = {
    'skipped_non_native': 'LVS skipped because the platform has no native LVS deck.',
    'skipped_drc_failed': 'LVS skipped because KLayout DRC reported violations.',
}


def read_drc_report(file, expected_top):
    tree = ET.parse(file)
    root = tree.getroot()
    if root.tag != 'report-database' or root.findtext('description') != TECHNOLOGY['drcDescription']:
        raise ValueError('KLayout report has unexpected identity')
    if root.findtext('top-cell') != expected_top:
        raise ValueError('KLayout DRC report names a different top cell')
    entries = root.find('items')
    if entries is None:
        raise ValueError('KLayout report does not contain a results section')
    counts = Counter(item.findtext('category','unknown') for item in entries.findall('item'))
    return sum(counts.values()), dict(counts), root.findtext('generator')


def report_count(file, expected_top):
    return read_drc_report(file,expected_top)[:2]


def endpoint_coverage(work, out, artifacts):
    script = HERE/'sta-coverage.tcl'
    report = out/'constraint-coverage.rpt'
    try:
        args = docker(work)[:-1] + ['-v',f'{script}:/sta-coverage.tcl:ro',
            '-e',f'CHIPGO_STA_LIBERTY={PLATFORM_DIR / TECHNOLOGY["files"]["liberty"]}',
            '-e',f'CHIPGO_STA_ODB=/work/{artifacts["odb"]["path"]}',
            '-e',f'CHIPGO_STA_SDC=/work/{artifacts["sdc"]["path"]}']
        root = work/'input'
        libs = macro_view_paths(read(root/'config.json'), root, 'ADDITIONAL_LIBS', '.lib')
        if libs:
            args += ['-e', 'CHIPGO_STA_MACRO_LIBS=' + ' '.join('/work'+path for path in libs)]
        if artifacts.get('spef'):
            args += ['-e',f'CHIPGO_STA_SPEF=/work/{artifacts["spef"]["path"]}']
        args += ['--entrypoint',OPENROAD,IMAGE,
                 '-no_init','-threads','1','-exit','/sta-coverage.tcl']
        result = command(args, report, 90)
        if result['returncode'] == 0 and 'ChipGO endpoint coverage completed' in report.read_text(errors='replace'):
            return report.relative_to(work).as_posix()
    except (OSError, ValueError, RuntimeError):
        pass
    return None


def layout_verification(work, gds, top, out, checks, rules=None):
    check_image()
    tag = out.name
    relative = '/work/'+gds.relative_to(work).as_posix()
    prefix = '/work/'+tag
    def base(policy=None):
        return docker(work, 'chipgo-verify-'+uuid.uuid4().hex, policy=policy)+[KLAYOUT,IMAGE,'-b']
    checks.run('stream',base()+['-r','/repo/desktop/eda/klayout_stream_check.py',
                       '-rd','in_gds='+relative,'-rd','expected_top='+top,
                       '-rd','receipt='+prefix+'/stream.json'], out/'stream.log',(out/'stream.json',),120)
    with checks.parse_report('stream'):
        stream = read(out/'stream.json')
        if not isinstance(stream, dict) or stream.get('top') != top:
            raise ValueError('GDS stream receipt does not identify the expected top cell')
    path = TECHNOLOGY['files']['drc']
    deck = '/work/'+(rules/path).relative_to(work).as_posix() if rules else PLATFORM_DIR/path
    report = out/'drc.lyrdb'
    drc=TECHNOLOGY.get('drc',{})
    values=dict(gds=relative,top=top,report=prefix+'/drc.lyrdb')
    arguments=drc.get('arguments',{'in_gds':'gds','report_file':'report'})
    parameters={**{key:values[role] for key,role in arguments.items()},**drc.get('options',{})}
    cloud = os.environ.get('CHIPGO_SSH_PARALLEL') == '1'
    grouped_deck = TECHNOLOGY['capabilities']['drcRuleGroups']
    policy = drc_policy(resource_policy(), grouped_deck, gds.stat().st_size, stream['bbox_um']) if cloud else None
    base_args = base(policy)
    cmd = base_args+['-r',deck]
    threads = None
    groups = 1
    if cloud:
        threads = str(policy['cpus'])
        if 'thr' in parameters:
            parameters['thr'] = threads
        else:
            index = base_args.index('--entrypoint')
            groups,slots = group_plan(grouped_deck,policy['cpus'],policy['memoryMiB'],gds.stat().st_size)
            cmd = base_args[:index]+['-e',f'CHIPGO_DRC_GROUPS={groups}','-e',f'CHIPGO_DRC_SLOTS={slots}',
                               '-e','CHIPGO_DRC_GDS_SHA256='+checks.artifacts['gds'],'-e','CHIPGO_DRC_TOP='+top,
                               '-v',f'{gds}:{relative}:ro','-v',f'{HERE/"parallel_drc.py"}:/parallel_drc.py:ro',
                               '--entrypoint','python3',IMAGE,'/parallel_drc.py',str(deck),TECHNOLOGY['assetHashes'][path]]
    deck_args=[part for key,value in parameters.items() for part in ('-rd',key+'='+value)]
    group_receipt = out/'drc-groups.json'
    checks.run('drc',cmd+deck_args,out/'klayout-drc.log',(report,group_receipt) if groups>1 else (report,),600)
    with checks.parse_report('drc'):
        count,categories,generator = read_drc_report(report,top)
        if groups > 1:
            partition = read(group_receipt)
            if (generator != GROUP_GENERATOR or len(partition['groups']) != groups
                    or partition['gds_sha256'] != checks.artifacts['gds']
                    or partition['source_deck_sha256'] != TECHNOLOGY['assetHashes'][path]
                    or partition['report_sha256'] != sha(report)
                    or sum(row['items'] for row in partition['groups'].values()) != count):
                raise ValueError('Incomplete grouped DRC receipt or mismatched evidence')
    review = {}
    if PLATFORM == 'nangate45' and grouped_deck and any(key.strip("'") == 'WELL.4' for key in categories):
        digest = checks.artifacts['gds']
        deck_hash = TECHNOLOGY['assetHashes'][path]
        review_args = base(policy)
        review_cmd = review_args[:review_args.index('--entrypoint')] + [
            '-v', f'{gds}:{relative}:ro', '-v', f'{HERE/"parallel_drc.py"}:/parallel_drc.py:ro',
            '-v', f'{HERE/"well_geometry.py"}:/well_geometry.py:ro',
            '--entrypoint', 'python3', IMAGE, '/parallel_drc.py', '--review-wells',
            str(deck), deck_hash, relative, digest, top, prefix]
        files = tuple(out/name for name in WELL_REPORTS)
        native_hash = sha(report)
        native_markers = sum(n for key,n in categories.items() if key.strip("'") == 'WELL.4')
        checks.outcome('drc','violations',count=count,categories=categories,review_status='INCONCLUSIVE')
        try:
            checks.run('drc_well',review_cmd,out/'well-review.log',files,600,
                       cache_inputs={'native':native_hash,'deck':deck_hash})
            with checks.parse_report('drc_well'):
                effective, details = well_review_result(out,top,digest,deck_hash)
                if sha(gds) != digest or details['native_report_sha256'] != native_hash:
                    raise ValueError('GDS or native report changed during WELL.4 review')
                if details['status'] == 'PASS_VERIFIED':
                    report = out/'drc-reviewed.lyrdb'
                    if report_count(report,top) != (sum(effective.values()),effective):
                        raise ValueError('Inconsistent reviewed DRC report')
                    count,categories = sum(effective.values()),effective
            checks.outcome('drc_well','passed' if details['status']=='PASS_VERIFIED' else 'violations',review=details)
        except (OSError, ValueError, KeyError, TypeError, ET.ParseError) as error:
            # A failed recheck cannot clear any native marker.
            report = out/'drc.lyrdb'
            if sha(report) != native_hash:
                raise ValueError('Native report changed during WELL.4 review') from error
            count,categories = report_count(report,top)
            details = dict(status='INCONCLUSIVE',error=str(error),native_markers=native_markers,
                           native_report_sha256=native_hash)
        review = dict(well_review=details,native_report=(out/'drc.lyrdb').relative_to(work).as_posix(),
                      review_status=details['status'])
    checks.outcome('drc','violations' if count else 'passed',count=count,categories=categories,**review,
                   **({'threads':int(threads),'requested_rule_groups':groups,
                       'executed_rule_groups':groups} if threads else {}))
    return dict(tool='KLayout',deck=TECHNOLOGY['files']['drc'],image=IMAGE,violations=count,categories=categories,
                gds_sha256=sha(gds),report=report.relative_to(work).as_posix(),
                report_sha256=sha(report),stream=stream,manufacturing_signoff=None,**review)


def functional_verdict(inputs, out, netlist, models, timeout):
    rtl = simulate(inputs,out/'rtl-functional',execution_timeout=timeout)
    gate = simulate(inputs,out/'gate-functional',netlist=netlist,cell_models=models,execution_timeout=timeout)
    passed = rtl.get('passed') is True and gate.get('passed') is True
    return rtl,gate,passed


def _verify_frozen_inputs(work, config):
    verified_inputs(work)
    verify_reuse(work)
    manifest=read(work.parent/'manifest.json')
    if manifest.get('image') != IMAGE or manifest.get('pins') != PINS:
        raise ValueError('Execution toolchain does not match the verifier pin')
    if config.get('PDK',PLATFORM) != PLATFORM or config.get('STD_CELL_LIBRARY',LIBRARY) != LIBRARY:
        raise ValueError('Frozen design technology differs from the verifier pin')
    return manifest


def _verify_artifacts(work, sources, implementation, top, artifacts):
    # Keep already checked entries for the incomplete verdict if a later file fails.
    for kind,suffix in ARTIFACTS.items():
        entry=implementation['artifacts'][kind]
        file=(work/entry['path']).resolve()
        if not file.is_relative_to(work) or not file.stat().st_size or sha(file)!=entry['sha256'] or sha(sources/('6_final'+suffix))!=entry['sha256']:
            raise ValueError('Final artifact differs from the implementation receipt: '+kind)
        artifacts[kind]=entry
    if implementation.get('artifact_schema')==2 or 'lef' in implementation['artifacts']:
        lef=verified_lef(work,top,artifacts['odb'])
        if lef!=implementation['artifacts'].get('lef'):
            raise ValueError('Abstract LEF differs from the implementation receipt')
        artifacts['lef']=lef


def _verify_metric_files(work, implementation, metrics_schema, metrics, raw):
    if sha(raw)!=implementation['metrics_sha256'] or metrics!=read(work/'input/runs/flow/final/metrics.json'):
        raise ValueError('Final timing or routing metrics changed')
    route_metrics=raw.with_name(ROUTE_REPORT)
    route_digest=sha(route_metrics) if route_metrics.is_file() else None
    if metrics_schema>=4 and route_digest!=implementation['route_metrics_sha256']:
        raise ValueError('Detailed routing evidence changed')
    return route_metrics, route_digest


def _verify_stage_receipts(work, manifest):
    stages=('synthesis','floorplan','placement','route','extracted_sta','signoff')
    for stage in stages:
        if read(work/f'{stage}-execution.json').get('returncode')!=0:
            raise ValueError('Stage did not complete: '+stage)
    for name,digest in manifest['inputs'].items():
        if manifest.get('project_design'):
            if sha(work.parent/'admitted-input'/name)!=digest or (name!='config.json' and sha(work/'input'/name)!=digest):
                raise ValueError('Admission evidence changed: '+name)


def _check_design_boundary(work, sources, artifacts, config, definition, metrics, problems):
    top = config["DESIGN_NAME"]
    mapped=mapped_ports(sources/'1_2_yosys.v',top)
    routed=mapped_ports(work/artifacts['nl']['path'],top)
    if mapped!=routed:
        problems.append('final_netlist_interface_changed')
    sdc=(work/artifacts['sdc']['path']).read_text(encoding='utf-8')
    if not primary_clock_matches(sdc,config):
        problems.append('final_clock_does_not_match_frozen_contract')
    if not re.search(r'^\s*set_propagated_clock\b',sdc,re.M):
        problems.append('final_clock_is_not_propagated')
    die=(definition.get('physical') or {}).get('die_area_um') or config.get('DIE_AREA')
    if die:
        expected=[float(x) for x in (die.split() if isinstance(die,str) else die)]
        observed,tolerance=measured_die_area(work/artifacts['def']['path'])
        if not all(math.isclose(a,b,rel_tol=0,abs_tol=tolerance) for a,b in zip(expected,observed)):
            problems.append('final_die_boundary_does_not_match')
    max_area=(definition.get('limits') or {}).get('max_area')
    instance=metrics.get('design__instance__area')
    if max_area is not None and (instance is None or instance>max_area):
        problems.append('standard_cell_area_limit')


def _record_physical_checks(checks, work, config, metrics, raw, route_metrics, route_digest, timing, route, antenna, electrical):
    timing_reports = {raw.relative_to(work).as_posix():sha(raw)}
    report = output_path(work,config,'reports')/'6_finish.rpt'
    if report.is_file():
        timing_reports[report.relative_to(work).as_posix()] = sha(report)
    checks.record('sta','passed' if timing else 'violations',metrics_sha256=sha(raw),evidence=timing_reports)
    route_count=metrics.get('route__drc_errors')
    route_reports={route_metrics.relative_to(work).as_posix():route_digest} if route_digest else {}
    checks.record('openroad_drc','passed' if route else 'unverified' if route_count is None else 'violations',
                  count=route_count,evidence=route_reports)
    checks.record('antenna',**antenna,evidence=route_reports)
    checks.record('electrical','passed' if all(row['status'] in ('passed','not_applicable') for row in electrical.values())
                  else 'violations' if any(row['status']=='violations' for row in electrical.values()) else 'unverified',
                  checks=electrical,metrics_sha256=sha(raw),evidence=timing_reports)


def _physical_failures(route, count, lvs_pass, antenna, electrical, *, lvs_required):
    physical_failures=[]
    if not route or count!=0:
        physical_failures.append('route_or_klayout_drc')
    if lvs_required and lvs_pass is not True:
        physical_failures.append('klayout_lvs')
    if antenna['status']!='passed':
        physical_failures.append('antenna')
    electrical_pass=all(row['status'] in ('passed','not_applicable') for row in electrical.values())
    if not electrical_pass:
        physical_failures.append('electrical')
    return physical_failures, electrical_pass


def audit(work, *, diagnostic=False, reverify=False):
    started = time.monotonic()
    code_identity = verifier_identity()
    code_hash = sha(Path(__file__))
    work=Path(work).resolve()
    config=read(work/'input/config.json')
    top=config['DESIGN_NAME']
    physical=physical_only(work/'input')
    task_file=work/'input/task-requirements.json'
    identity=read(task_file) if task_file.is_file() else {}
    policy=identity.get('verificationPolicy','physical-signoff' if physical else 'functional-and-physical')
    contract_file=work/'input/verification-contract.json'
    contract=read(contract_file) if contract_file.is_file() else {}
    attempt=1
    prefix='verification-diagnostic' if diagnostic else 'verification'
    while True:
        out=work/f'{prefix}-{attempt:02d}'
        try:
            out.mkdir()
            break
        except FileExistsError:
            attempt+=1
    problems=[]
    artifacts={}
    metrics={}
    layout=None
    lvs=None
    native_lvs = TECHNOLOGY['capabilities']['nativeLvs']
    mode = None if native_lvs else 'skipped_non_native'
    timing=False
    route=False
    functional=None
    rtl={}
    gate={}
    complete=False
    definition=(identity.get('requirements') or {}).get('definition') or {}
    boundary={}
    checks=None
    constraint_report=None
    antenna=antenna_check({})
    electrical=electrical_checks({}, {})
    try:
        manifest = _verify_frozen_inputs(work, config)
        if native_lvs:
            mode = lvs_mode(config)
        implementation=read(work/'physical-evidence.json')
        sources=output_path(work,config,'results')
        _verify_artifacts(work, sources, implementation, top, artifacts)
        metrics_schema=implementation.get('metrics_schema',1)
        if type(metrics_schema) is not int or not 1<=metrics_schema<=METRICS_SCHEMA:
            raise ValueError('Unsupported implementation metrics schema')
        metrics,raw=read_flow_metrics(work,config,final=True,schema=metrics_schema)
        route_metrics, route_digest = _verify_metric_files(work, implementation, metrics_schema, metrics, raw)
        _verify_stage_receipts(work, manifest)
        _check_design_boundary(work, sources, artifacts, config, definition, metrics, problems)
        route=metrics.get('route__drc_errors')==0
        timing=all(type(value) in (int,float) and math.isfinite(value) and value>=0
                   for value in (metrics.get('timing__setup__ws'), metrics.get('timing__hold__ws')))
        measured=metrics if metrics_schema>=2 else read_flow_metrics(work,config,final=True,schema=2)[0]
        antenna=antenna_check(measured)
        electrical=electrical_checks(measured,read(raw))
        complete=True
        checks=PhysicalChecks(work,out,signoff_budget(manifest) if physical else None,
                              artifacts,started,project_progress=not diagnostic)
        _record_physical_checks(checks, work, config, metrics, raw, route_metrics,
                                route_digest, timing, route, antenna, electrical)
        rules=unpack_rules(out)
        try:
            layout=layout_verification(work,work/artifacts['gds']['path'],top,out,checks,rules)
            if layout['gds_sha256']!=artifacts['gds']['sha256']:
                raise ValueError('KLayout checked a changed GDS')
            boundary_problems,boundary=physical_contract_check(config,definition,layout['stream'])
            problems.extend(boundary_problems)
        except (OSError,ValueError,KeyError,TypeError,RuntimeError,ET.ParseError) as error:
            problems.append(str(error))
        # A native comparison is mandatory for acceptance. A verified DRC
        # rejection already prevents acceptance and can go straight to repair.
        if native_lvs and layout and layout['violations'] > 0:
            mode = 'skipped_drc_failed'
        if mode in LVS_SKIPS:
            checks.record('lvs', 'skipped', reason=mode)
        else:
            try:
                lvs=check_lvs(work,out,work/artifacts['gds']['path'],work/artifacts['odb']['path'],top,checks,rules)
                if lvs.get('mode','full') != mode:
                    raise ValueError('LVS result differs from the frozen comparison scope')
                if lvs['gds_sha256']!=artifacts['gds']['sha256'] or lvs['odb_sha256']!=artifacts['odb']['sha256']:
                    raise ValueError('LVS inputs differ from the verified final GDS or ODB')
            except (OSError,ValueError,KeyError,TypeError,RuntimeError,ET.ParseError) as error:
                lvs=None
                problems.append(str(error))
        if not physical:
            from orfs_flow import gate_models
            functional_timeout=manifest.get('functional_timeout')
            rtl,gate,functional = functional_verdict(
                work/'input',out,work/artifacts['nl']['path'],gate_models(work,out),functional_timeout)
        constraint_report=endpoint_coverage(work,out,artifacts)
    except (OSError,ValueError,KeyError,TypeError,RuntimeError,ET.ParseError) as error:
        problems.append(str(error))
    count=layout.get('violations') if layout else None
    lvs_pass=lvs.get('passed') is True if lvs is not None else None
    skipped = mode in LVS_SKIPS
    physical_failures, electrical_pass = _physical_failures(
        route, count, lvs_pass, antenna, electrical, lvs_required=not skipped)
    physical_pass=not physical_failures and not problems
    passed=bool(complete and timing and physical_pass and (physical or functional is True))
    scope=verification_scope(contract,identity,rtl,gate) if not physical else dict(
        verification_method='physical-only', independent_process=True,
        functional_status='benchmark-assumed' if identity.get('benchmark') else 'not-performed',
        limitations=[])
    rule_name=TECHNOLOGY['ruleLabel']
    scope.update(platform=PLATFORM,timing_corners=[TECHNOLOGY['corner']],
                 antenna_repair_mode=TECHNOLOGY['capabilities']['antennaRepairMode'],
                 layout_check=f'{rule_name} KLayout DRC' + ('' if skipped else ' and LVS'),
                 benchmark=identity.get('benchmark'),lvs='skipped' if skipped else 'passed' if lvs_pass else 'failed' if lvs is not None else 'unverified',
                 lvs_mode=mode,manufacturing_signoff=None)
    if skipped:
        scope['limitations'].append(LVS_SKIPS[mode])
    elif mode == 'macro_blackbox':
        scope['limitations'].append('LVS compares chip wiring, macro terminal connectivity and standard cells. '
                                    'Hard macro internals are not verified without CDL.')
    scope['limitations'].append(f'{rule_name} research rules; foundry signoff is unverified')
    verdict=dict(acceptance_id=str(uuid.uuid4()),verification_policy=policy,acceptance_schema=2,
                 verifier_identity=code_identity,verifier_sha256=code_hash,
                 physical_timeout_seconds=checks.timeout if checks else None,
                 antenna_check=antenna,
                 electrical_pass=electrical_pass,electrical_checks=electrical,
                 physical_checks=checks.receipts if checks else {},
                 verification_seconds=round(time.monotonic()-started,3),
                 passed=passed,result_status=result_status(passed=passed, incomplete=not complete,
                                                          limitations=mode == 'macro_blackbox'),
                 rtl2gds_complete=complete,physical_pass=physical_pass,timing_pass=timing,functional_pass=functional,
                 failed_timing=[] if timing else ['typical_setup_or_hold'],failed_physical=physical_failures,
                 verification_scope=scope,physical_contract=boundary,
                 manufacturing_signoff=None, lvs_pass=lvs_pass,lvs_mode=mode,
                 lvs_diagnosis=dict(status='skipped',reason=mode) if skipped else diagnose_lvs(checks.receipts if checks else {},lvs),
                 artifacts=artifacts,metrics=metrics,
                 problems=problems,layout_verification=layout,lvs_verification=lvs,rtl=rtl,gate=gate,constraint_report=constraint_report,
                 metrics_sha256=sha(work/'input/runs/flow/final/metrics.json') if (work/'input/runs/flow/final/metrics.json').is_file() else None)
    verdict['physical_metrics']={'route__drc_errors':metrics.get('route__drc_errors'),'klayout__drc_error__count':count}
    if not passed and complete:
        verdict['measured_repairs']=measured_repairs(work,verdict,top)
    if lvs is not None:
        verdict['physical_metrics']['design__lvs_error__count']=len(lvs['failed_circuits']) or int(not lvs_pass)
    report_files=[out/name for name in ('drc.lyrdb','drc-reviewed.lyrdb',*WELL_REPORTS,'stream.json','layout.lvsdb','lvs.json','reference.cdl','physical-checks.json')]
    if lvs is not None and lvs.get('method')=='sram_transistor_topology':
        report_files.extend(out/name for name in ('layout-sram.lvsdb','lvs-sram.json','lvs-sram-normalization.json','topology.json'))
    if mode == 'macro_blackbox':
        report_files.extend(out/name for name in ('macro-blackboxes.json','macro-abstract.cdl','compare-macro-blackboxes.lvs'))
    if constraint_report:
        report_files.append(work/constraint_report)
    verdict['evidence']=[dict(path=p.relative_to(work).as_posix(),sha256=sha(p)) for p in report_files if p.is_file()]
    save(out/'verdict.json',verdict)
    if not diagnostic:
        save(work/'verdict.json',verdict)
    return verdict


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--work',type=Path,required=True)
    parser.add_argument('--diagnostic',action='store_true')
    parser.add_argument('--reverify',action='store_true')
    args=parser.parse_args()
    work=args.work.resolve()
    if args.diagnostic:
        result=audit(work,diagnostic=True)
    else:
        with exclusive_lock(work/'.verification.lock'):
            if args.reverify and physical_only(work/'input'):
                timeout=signoff_budget(read(work.parent/'manifest.json'))
                if repeated_verification(work,timeout):
                    parser.exit(2,'Identical failed signoff already recorded. Use its evidence to choose a repair.\n')
            project = None
            if args.reverify and (work.parent/'desktop-task.json').is_file():
                spec = read(work.parent/'desktop-task.json').get('projectArtifacts')
                if spec:
                    from project_stage_records import ProjectStages
                    project = ProjectStages(spec, work.parent)
            with capture_stage_commands(work/'signoff-commands.jsonl' if project else None):
                result=audit(work,reverify=args.reverify)
            result['verifier_exit']=0 if result['passed'] else 1
            result=publish_acceptance(work.parent,work,result)
            if args.reverify and (work/'stages').is_dir():
                from stage_artifacts import index_stage
                index_stage(work,read(work/'input/config.json'),'signoff',project=project,
                            status='passed' if result['passed'] else 'failed',
                            result={**result,'seconds':result.get('verification_seconds')})
    print(result['result_status'])
    raise SystemExit(0 if result['passed'] else 1)
