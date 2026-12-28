"""Files mirrored by built-in ORFS over SSH and files available on request."""

import os
from pathlib import Path
import re
import xml.etree.ElementTree as ET

from common import read, save, sha


FINAL_ROLES = frozenset(('gds', 'nl', 'def', 'odb', 'sdc', 'spef', 'lef'))
MAX_AUTO_DELIVERY_BYTES = 16 * 1024 * 1024
RUN_RECEIPTS = frozenset(('manifest.json', 'desktop-task.json', 'desktop-status.json',
                          'status.json', 'summary.json', 'events.jsonl', 'harness-plan.json'))
STAGE_INDEX = frozenset(('README.md', 'manifest.json', 'execution.json', 'metrics.json', 'run.json'))
ATTEMPT_RECEIPTS = frozenset((
    'input-lock.json', 'implementation-identity.json', 'attempt-change.json', 'handoffs.json',
    'checkpoint-reuse.json', 'physical-evidence.json', 'verdict.json', 'power-estimate.json', 'power-failure.json', 'power-preflight.json',
    'lef-export.json', 'synthesis-admission.json', 'rtl-feedback.json', 'stage-failure.json',
    'model-decision.json', 'analysis-evidence.json', 'acceptance.json', 'progress.json', 'workbench-evidence.json', 'design-graph.json.gz',
))
CHECK_SUMMARIES = frozenset(('verdict.json', 'stream.json', 'lvs.json', 'physical-checks.json','drc-groups.json','well-geometry.json','well-review.json','well-unsplit.lyrdb',
                             'macro-blackboxes.json','lvs-sram.json','lvs-sram-normalization.json','topology.json'))
IDENTITY = re.compile(r'attempt-\d+')


def files_below(root):
    for directory, subdirs, names in os.walk(root):
        subdirs[:] = sorted(name for name in subdirs if not name.startswith('.') and name != '__pycache__'
                            and not re.fullmatch(r'layout-data-[0-9a-f]{24}',name))
        for name in sorted(names):
            file = Path(directory)/name
            if not name.startswith('.') and name != 'sim' and not file.is_symlink() and file.is_file():
                yield file.relative_to(root).as_posix(), file


def final_paths(job, *, accepted=False):
    paths = {}
    receipt = 'verdict.json' if accepted else 'physical-evidence.json'
    for manifest in job.glob('attempt-*/'+receipt):
        record = read(manifest)
        if accepted and (record.get('passed') is not True or record.get('result_status') not in ('PASS','PASS_WITH_LIMITATIONS')):
            continue
        for role, item in record.get('artifacts', {}).items():
            if role in FINAL_ROLES and re.fullmatch(f'input/runs/flow/final/{role}/[^/]+',item.get('path','')):
                paths[manifest.parent.name+'/'+item['path']] = item['sha256']
    return paths


def category(relative, final, file=None):
    parts = relative.split('/')
    name = parts[-1]
    if len(parts) == 1:
        return 'summary' if name in RUN_RECEIPTS else None
    if parts[0] == 'admitted-input':
        return 'input'
    if not IDENTITY.fullmatch(parts[0]):
        return None
    parent = parts[1]
    if relative in final:
        return 'final'
    if len(parts) == 2 and re.fullmatch(r'ssh-layout-(floorplan|placement|cts|route)\.json\.gz', name):
        return 'summary'
    if parent == 'stage-toolchain':
        return 'toolchain'
    if parent == 'stages':
        if (name in STAGE_INDEX and len(parts) <= 4) or name.endswith('.ref.json'):
            return 'summary'
        return 'stage'
    if parent == 'implementation':
        if (file and len(parts) == 7 and parts[2] == 'reports' and
                parts[5:] == ['base','6_finish.rpt'] and file.stat().st_size <= 1024*1024):
            return 'summary'
        return 'summary' if len(parts) > 3 and parts[2] == 'logs' and name.endswith('.json') else (
            'stage' if len(parts) > 2 and parts[2] == 'results' else 'diagnostics')
    if parent == 'input':
        if tuple(parts[2:5]) == ('runs','flow','final'):
            return 'summary' if name in ('metrics.json','STAGES.md') else 'stage'
        return 'input' if 'runs' not in parts[2:3] else 'diagnostics'
    if parent == 'checkpoints' and name.endswith('.json'):
        return 'summary'
    if parent.startswith('verification-') and name in CHECK_SUMMARIES:
        return 'summary'
    if name == 'fixture.json' or name == 'receipt.json':
        return 'summary'
    if len(parts) == 2 and (name in ATTEMPT_RECEIPTS or name.endswith(('-execution.json','-progress.json'))):
        return 'summary'
    if name.endswith('.vcd'):
        return 'waveform'
    if name.endswith(('.lvsdb','.lyrdb')):
        return 'verification'
    return 'diagnostics'


def describe(relative, file):
    stat = file.stat()
    return {'path':relative,'bytes':stat.st_size,'stamp':f'{stat.st_mtime_ns}:{stat.st_size}'}


def changed_file(relative, file, known, *, expected_hash=None):
    info = describe(relative,file)
    if known.get(relative) != info['stamp']:
        return {**info, 'sha256':expected_hash or sha(file)}
    return None


def write_workbench_summary(work):
    """Mirror small excerpts from this attempt without transferring full logs or DRC databases."""
    config = read(work/'input/config.json')
    top, platform = config.get('DESIGN_NAME', ''), config.get('PDK', '')
    if not all(isinstance(v, str) and re.fullmatch(r'[\w$-]+', v) for v in (top, platform)):
        return
    base = Path(platform)/top/'base'
    logs = work/'implementation/logs'/base
    timing = work/'implementation/reports'/base/'6_finish.rpt'
    sources = {}
    for stage, key, file in (('placement','placement',logs/'3_5_place_dp.log'),
                             ('route','routing',logs/'5_1_grt.log'),
                             ('signoff','timing',timing)):
        if (work/(stage+'-execution.json')).is_file():
            sources[key] = file
    verdict = work/'verdict.json'
    if verdict.is_file():
        report = read(verdict).get('layout_verification', {}).get('report') or ''
        if re.fullmatch(r'verification-\d+/drc(?:-reviewed)?\.lyrdb', report):
            sources['markers'] = work/report
    sources = {k:f for k,f in sources.items() if f.is_file() and f.resolve() == f}
    stamps = {k:describe(f.relative_to(work).as_posix(), f) for k,f in sources.items()}
    output = work/'workbench-evidence.json'
    if not stamps or output.is_file() and read(output).get('sources') == stamps:
        return
    result = {'sources': stamps}
    for key, file in sources.items():
        if key == 'markers':
            # Retain only top-cell geometry. KLayout databases stay on the server.
            top_cell, items = '', []
            for _, node in ET.iterparse(file, events=('end',)):
                if node.tag == 'top-cell':
                    top_cell = node.text
                if node.tag == 'item':
                    if node.findtext('cell') == top_cell and node.find('values/value') is not None:
                        snippet = ET.tostring(node, encoding='unicode')
                        if len(snippet) <= 8192:
                            items.append(snippet)
                    node.clear()
                    if len(items) >= 40:
                        break
            result['markerItems'] = ''.join(items)
        elif key == 'timing':
            # Normal reports are mirrored intact. Retain complete path blocks from larger reports.
            if file.stat().st_size > 1024*1024:
                with file.open('rb') as stream:
                    sample = stream.read(192*1024).decode('utf-8', errors='replace')
                result['timingPaths'] = sample.rpartition('Startpoint:')[0]
        else:
            with file.open(encoding='utf-8', errors='replace') as stream:
                for line in stream:
                    if key == 'placement' and re.search(r'\b(?:HPWL after|Final HPWL)\s+', line, re.I):
                        result['hpwlLine'] = line.strip()[:256]
                    if key == 'routing':
                        if 'Final congestion report:' in line:
                            result['routingTotal'] = ''
                        elif 'routingTotal' in result and re.match(r'^Total\s+\d+\s+\d+\s+[\d.]+%', line):
                            result['routingTotal'] = line.strip()[:256]
    save(output, result)


def select_outputs(job, known, *, cost=False, project=False):
    selected = {}
    if cost or project:
        for relative,file in files_below(job):
            if cost and not re.fullmatch(r'(action|eda)-[\w-]+\.json',relative):
                continue
            if project and not (file.name in STAGE_INDEX and len(relative.split('/')) <= 3
                                or relative.endswith('.ref.json')):
                continue
            row = changed_file(relative,file,known)
            if row:
                selected[relative] = row
        return selected

    accepted = final_paths(job,accepted=True)
    final = {**final_paths(job),**accepted}
    for work in job.glob('attempt-*'):
        if (work/'placement-execution.json').is_file() or (work/'route-execution.json').is_file():
            try:
                write_workbench_summary(work)
                if (work/"signoff-execution.json").is_file():
                    from analysis.design_graph import publish
                    publish(work)
            except (OSError, ValueError, KeyError, TypeError, ET.ParseError):
                # A report can still be in flight. The next sync retries it.
                pass
    inputs = {}
    for lock in job.glob('attempt-*/input-lock.json'):
        inputs.update({f'{lock.parent.name}/input/{key}':value for key,value in read(lock).items()})
    for relative,file in files_below(job):
        kind = category(relative,final,file)
        if kind not in ('summary', 'final', 'input'):
            continue
        row = changed_file(relative,file,known,expected_hash=final.get(relative) or inputs.get(relative))
        if row and (kind != 'final' or relative in accepted or row['bytes'] <= MAX_AUTO_DELIVERY_BYTES):
            selected[relative] = row
    return selected


def catalog(job):
    accepted = final_paths(job,accepted=True)
    final = {**final_paths(job),**accepted}
    result = []
    for relative,file in files_below(job):
        kind = category(relative,final,file)
        if not kind or kind in ('summary','input','toolchain'):
            continue
        info = describe(relative,file)
        if kind == 'final' and (relative in accepted or info['bytes'] <= MAX_AUTO_DELIVERY_BYTES):
            continue
        parts = relative.split('/')
        if parts[1] == 'stages':
            info['stage'] = parts[2]
        result.append({**info,'kind':kind})
    return result


def toolchain_outputs(job, known):
    selected = {}
    manifest = job/'manifest.json'
    if not manifest.is_file():
        return selected
    recorded = read(manifest)
    identity = recorded.get('tool_identity', {})
    version = '|'.join(str(identity.get(k) or '') for k in ('image_id', 'platform'))
    files = {}
    for stage_manifest in job.glob('attempt-*/stages/*/manifest.json'):
        for relative,row in read(stage_manifest).get('files',{}).items():
            origin = row.get('source','')
            if origin.startswith('stage-toolchain/'):
                files[stage_manifest.parent.parent.parent/origin] = row
            elif origin.startswith('engine/'):
                files[stage_manifest.parent/relative] = row
    for file,record in files.items():
        if file.resolve() != file or not file.is_relative_to(job) or not file.is_file():
            continue
        relative = file.relative_to(job).as_posix()
        row = changed_file(relative,file,known,expected_hash=record['sha256'])
        if row:
            selected[relative] = {**row,'version':version}
    return selected


def get_artifact(job, relative):
    parts = relative.split('/')
    if (len(parts) < 2 or not IDENTITY.fullmatch(parts[0]) or
        any(part in ('', '.', '..') or part.startswith('.') for part in parts)
        or re.search(r'[\\:\r\n\0]', relative) or parts[-1] == 'sim'):
        raise ValueError('Invalid remote run artifact path')
    file = job.joinpath(*parts)
    if (parts[1:] == ['workbench-evidence.json'] and file.resolve() == file and
            (file.parent/'route-execution.json').is_file()):
        write_workbench_summary(file.parent)
    if file.resolve() != file or not file.is_file():
        raise ValueError('Remote run artifact is unavailable: '+relative)
    return changed_file(relative,file,{})
