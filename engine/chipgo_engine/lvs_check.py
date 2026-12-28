"""Run the selected platform's locked LVS against the final GDS and ODB."""
import re
import uuid
from toolchain import OPENROAD, KLAYOUT
from common import HERE, IMAGE, PINS, PLATFORM_DIR, TECHNOLOGY, docker, read, sha
from lvs_blackbox import blackbox_views, prepare_blackboxes, validate_blackbox_evidence
from lvs_sram import compare_sram_hierarchy, matching_sram_views, merge_macro_libraries
from orfs_flow import lvs_mode, macro_view_paths
from platform_assets import rule_bundle
from spice_inputs import validate_reference


RULES = HERE/'lvs'


def check_deck():
    lvs=TECHNOLOGY['lvs']
    if lvs['deck'] not in TECHNOLOGY.get('localRules', {}):
        if rule_bundle():
            return TECHNOLOGY['signoffBundle']['members'][lvs['deck']]
        return TECHNOLOGY['assetHashes'][lvs['deck']]
    digest=sha(HERE/lvs['deck'])
    if digest!=TECHNOLOGY['localRules'][lvs['deck']]:
        raise ValueError('LVS deck does not match its lock')
    return digest


def extraction_failure(text):
    """A deterministic connectivity rejection is not a transient tool crash."""
    issues=list(dict.fromkeys(line.strip() for line in text.splitlines()
                              if re.match(r'^\[(must-connect|soft-connect)\]',line.strip())))
    if issues and 'Errors encountered during netlist extraction' in text:
        return dict(status='connectivity_error',failure_class='unresolved_connections',
                    extraction_issues=issues[:20],transient=False)
    if 'CHIPMIND_LVS_RESERVED_LAYER' in text or 'CHIPGO_LVS_RESERVED_LAYER' in text:
        return dict(status='invalid_input',failure_class='extraction_layer_collision',transient=False)
    if 'CHIPGO_LVS_MACRO_INTERFACE' in text:
        return dict(status='invalid_input',failure_class='macro_view_mismatch',transient=False)
    if "Can't find a schematic counterpart for the top cell" in text:
        return dict(status='reference_error',failure_class='reference_mismatch',transient=False)
    return None


def diagnose_lvs(checks, comparison):
    if comparison is not None:
        return {'status':'passed','method':comparison.get('method','hierarchical')} if comparison['passed'] else {
            'status':'mismatch','failed_circuits':comparison['failed_circuits'],
            'extraction_issues':comparison.get('extraction_issues',[]),
            'well_tie_evidence':comparison.get('well_tie_evidence'),
            'failure_class':'unresolved_connections' if comparison.get('extraction_issues') and not comparison['failed_circuits'] else 'topology_mismatch'}
    for stage in ('lvs_sram_prepare','lvs_sram_compare','lvs_sram_report','lvs_reference','lvs_compare','lvs_report'):
        receipt=checks.get(stage)
        if receipt and receipt['status'] not in ('completed','passed'):
            return {'status':receipt['status'],'stage':stage,
                    'exit_code':receipt.get('returncode'),'milestones':receipt.get('last_milestones',[]),
                    'failure_class':receipt.get('failure_class'),
                    'extraction_issues':receipt.get('extraction_issues',[]),
                    'transient':receipt['status'] in ('cancelled','monitor_error','out_of_memory','process_error')}
    return {'status':'unverified'}


def connect_reference_supplies(reference, destination, aliases):
    """Attach explicit CDL bulk terminals omitted by the implementation LEF."""
    text=reference.read_text(encoding='utf-8')
    statements=re.sub(r'\n[ \t]*\+[ \t]*', ' ', text).splitlines()
    ports={row[1].upper():[pin.upper() for pin in row[2:]] for line in statements
           if (row:=line.split()) and row[0].upper()=='.SUBCKT'}
    connected=[]
    for line in statements:
        if line.lstrip()[:1].upper()=='X':
            parts=line.split()
            pins=ports.get(parts[-1].upper(),[])
            if len(parts)==len(pins)+2:
                for terminal,supply in aliases.items():
                    if terminal in pins and supply in pins:
                        position=pins.index(terminal)+1
                        if re.fullmatch(r'_unconnected_\d+',parts[position]):
                            parts[position]=parts[pins.index(supply)+1]
                line=' '.join(parts)
        connected.append(line)
    destination.write_text('\n'.join(connected)+'\n',encoding='utf-8')


def check_lvs(work, out, gds, odb, top, checks, rules=None):
    def container_path(file):
        return '/work/'+file.relative_to(work).as_posix()

    files = dict(odb=odb, design_cdl=out/'design.cdl', reference_cdl=out/'reference.cdl')
    arguments = {name: container_path(file) for name, file in files.items()}
    library = TECHNOLOGY['files']['cdl']
    standard_cdl = container_path(rules/library) if rules else (PLATFORM_DIR/library).as_posix()
    inputs = work/'input'
    config = read(inputs/'config.json')
    macro_cdls = macro_view_paths(config, inputs, 'ADDITIONAL_CDL', '.cdl')
    mode = lvs_mode(config)
    views = blackbox_views(config, inputs) if mode == 'macro_blackbox' else None
    cache, reference_reports = {}, [files['reference_cdl']]
    if views:
        arguments.update(macro_interfaces=container_path(out/'macro-interfaces.txt'),
                         abstract_library=container_path(out/'macro-abstract.cdl'))
        reference_reports.extend((out/'macro-interfaces.txt', out/'macro-abstract.cdl'))
        cache['cache_inputs'] = views['hashes']
    elif macro_cdls:
        cache['cache_inputs'] = {path: sha(work/path.lstrip('/')) for path in macro_cdls}
    masters = [standard_cdl, *('/work'+path for path in macro_cdls)]
    if TECHNOLOGY['capabilities']['sramComparison'] and len(macro_cdls) > 1:
        merged = out/'macro-library.cdl'
        merge_macro_libraries([work/path.lstrip('/') for path in macro_cdls], merged)
        masters = [standard_cdl, container_path(merged)]
    if any(not re.fullmatch(r'/[a-zA-Z0-9_./-]+', value) for value in (*arguments.values(), *masters)):
        raise ValueError('Unsafe LVS reference path')
    arguments['masters'] = ' '.join(masters)
    if TECHNOLOGY['lvs'].get('includeFillers'):
        arguments['include_fillers']='1'
    deck_digest=check_deck()
    scripts = '/eda/lvs/'
    wrapper = out/'lvs-reference.tcl'
    wrapper.write_text(''.join(f'set {key} {{{value}}}\n' for key,value in arguments.items())+
                       'source '+scripts+'write_reference.tcl\n', encoding='utf-8')
    def base(*mounts):
        args = docker(work, 'chipgo-lvs-'+uuid.uuid4().hex)
        args[-1:-1] = ['-v',f'{RULES}:{scripts.rstrip("/")}:ro', *mounts]
        return args
    reference_log = out/'lvs-cdl.log'
    try:
        checks.run('lvs_reference',base()+[OPENROAD,IMAGE,'-exit',container_path(wrapper)],
                   reference_log,tuple(reference_reports),120,**cache)
    except ValueError as error:
        if views and reference_log.is_file():
            issue = next((line.strip() for line in reference_log.read_text(errors='replace').splitlines()
                          if 'CHIPGO_LVS_MACRO_SUPPLY:' in line), None)
            if issue:
                checks.outcome('lvs_reference','connectivity_error',failure_class='macro_supply_mismatch',
                               extraction_issues=[issue], transient=False)
                raise ValueError(issue) from error
        raise
    report, receipt = out/'layout.lvsdb', out/'lvs.json'
    lvs=TECHNOLOGY['lvs']
    if lvs.get('referenceSupplies'):
        connected=out/'reference-supplies.cdl'
        connect_reference_supplies(files['reference_cdl'],connected,lvs['referenceSupplies'])
        files['reference_cdl']=connected
    mounts = []
    tool = {'klayout_image':PINS['image_id']}
    report_script = scripts+'read_report.py'
    verbose = []
    if lvs['deck'] in TECHNOLOGY.get('localRules', {}):
        deck = HERE/lvs['deck']
        deck_arg = '/eda/'+lvs['deck']
        mounts = ['-v',f'{deck}:{deck_arg}:ro']
        verbose = ['-d','21']
    else:
        deck_arg = container_path(rules/lvs['deck']) if rules else (PLATFORM_DIR/lvs['deck']).as_posix()
    klayout = base(*mounts)+[KLAYOUT,IMAGE,'-b']
    # write_reference.tcl concatenates the master libraries and design.
    validate_reference(files['reference_cdl'], allow_includes=False)
    values=dict(gds=container_path(gds),top=top,reference=container_path(files['reference_cdl']),
                report=container_path(report),extracted=container_path(out/'extracted.cir'))
    deck_args=[part for option,role in lvs['arguments'].items() for part in ('-rd',option+'='+values[role])]
    deck_args += [part for option,value in lvs.get('options',{}).items() for part in ('-rd',option+'='+value)]
    macro_args, catalogue = [], None
    if views:
        catalogue, comparison = prepare_blackboxes(views, out/'macro-interfaces.txt', files['reference_cdl'],
                                                   HERE/lvs['deck'], top, out)
        deck_arg = container_path(comparison)
        macro_args = ['-rd', 'macro_catalogue=' + container_path(catalogue)]
        cache['cache_inputs'] = dict(views['hashes'], catalogue=sha(catalogue), comparison=sha(comparison))
    log = out/'klayout-lvs.log'
    try:
        checks.run('lvs_compare',klayout+verbose+['-r',deck_arg,*deck_args,*macro_args],log,(report,),600,**cache)
    except ValueError as error:
        # Verbose extraction may generate a long progress log. These are the
        # latest measured milestones and remain separate from the LVS verdict.
        compare_receipt = checks.receipts['lvs_compare']
        if log.is_file():
            with log.open('rb') as stream:
                stream.seek(max(0,log.stat().st_size-65536))
                lines = stream.read().decode(errors='replace').splitlines()
            milestones = [line.strip()[:300] for line in lines
                          if line.strip() and not line.lstrip().startswith(('..','EDA_CGROUP_EVIDENCE='))]
            if milestones:
                checks.outcome('lvs_compare',compare_receipt['status'],last_milestones=milestones[-6:])
            classification=extraction_failure('\n'.join(lines))
            if classification and compare_receipt['status']=='process_error':
                status=classification.pop('status')
                checks.outcome('lvs_compare',status,**classification)
                raise ValueError(f'lvs_compare: {status}; see {out.name}/physical-checks.json') from error
        raise
    report_args=['-r',report_script,'-rd','expected_top='+top,'-rd','lvs_report='+container_path(report),
                 '-rd','receipt='+container_path(receipt)]
    if lvs['wellGeometry']:
        report_args+=['-rd','input_gds='+container_path(gds)]
    checks.run('lvs_report',klayout+report_args+macro_args,out/'lvs-report.log',(receipt,),120,**cache)
    result = lvs_result(receipt, report, files, checks, deck_digest, tool, gds, odb, catalogue=catalogue)
    if views:
        return dict(result, mode=mode, macro_catalogue_sha256=sha(catalogue), comparison_sha256=sha(comparison))
    sram_views = matching_sram_views(config, inputs, result) if TECHNOLOGY['capabilities']['sramComparison'] else None
    if sram_views is None:
        return dict(result, mode=mode)
    receipt, report, evidence = compare_sram_hierarchy(out, checks, klayout, HERE/lvs['deck'], top, gds,
                                                       files['reference_cdl'], sram_views, work=work)
    verified = lvs_result(receipt, report, files, checks, deck_digest, tool, gds, odb, stage='lvs_sram_report')
    return dict(verified, **evidence, mode=mode, hierarchical_comparison=dict(
        passed=result['passed'], top_matched=result['top_matched'], failed_circuits=result['failed_circuits'],
        report=result['report'], report_sha256=result['report_sha256']))


def lvs_result(receipt, report, files, checks, deck_digest, tool, gds, odb, *, stage='lvs_report', catalogue=None):
    with checks.parse_report(stage):
        result = read(receipt)
        if type(result.get('passed')) is not bool or not isinstance(result.get('failed_circuits'),list):
            raise ValueError('LVS comparison receipt has an invalid status')
        if catalogue:
            validate_blackbox_evidence(read(catalogue), result)
    checks.outcome(stage,'passed' if result.get('passed') is True else 'mismatch')
    return dict(result, **tool, deck_sha256=deck_digest, gds_sha256=sha(gds), odb_sha256=sha(odb),
                reference_sha256=sha(files['reference_cdl']), report_sha256=sha(report),
                report=report.relative_to(checks.work).as_posix())
