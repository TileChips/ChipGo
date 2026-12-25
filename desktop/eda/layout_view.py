"""Prepare a bounded, read-only view of one attempt's OpenDB evidence."""
import json
import hashlib
import os
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
from pathlib import Path

from toolchain import OPENROAD
from common import DEFAULT_PDK, HERE, IMAGE, ORFS_PLATFORMS, command, docker, publish_path, save, sha
from file_lock import exclusive_lock


def progress(phase):
    print(json.dumps({'layout_progress': phase}), flush=True)


def source(work, relative):
    if not isinstance(relative, str) or not relative:
        return None
    file = (work / relative).resolve()
    if file.is_relative_to(work) and file.is_file() and file.suffix == '.odb':
        return file
    return None


def read_json(file):
    try:
        return json.loads(file.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}


STAGE_ODB = {'floorplan':'2_floorplan', 'placement':'3_place', 'cts':'4_cts', 'route':'5_route'}


def schedule(work, stage):
    """Warm viewer evidence after a completed ORFS stage, outside the stage budget."""
    # Checkpoint geometry is prepared by the viewer from the completed ODB.
    # A stage receipt never waits for a viewer or takes its export lock.
    if stage != 'signoff':
        return
    config = read_json(work / 'input/config.json')
    name, platform = config.get('DESIGN_NAME'), config.get('PDK') or DEFAULT_PDK
    if platform not in ORFS_PLATFORMS or not isinstance(name,str) or name in ('.','..') or not re.fullmatch(r'[\w$.-]+',name):
        return
    results = work / 'implementation/results' / platform / name / 'base'
    candidate = '6_final.gds'
    if not (results / candidate).is_file():
        return
    env = dict(os.environ)
    for name in ('CHIPGO_TASK_COST','CHIPGO_COST_PHASE','CHIPGO_STAGE_COMMAND_LOG','EDA_CANCEL_FILE','CHIPGO_REMOTE_PROCESS_GROUP'):
        env.pop(name,None)
    log = work / ('layout-auto-' + stage + '.log')
    with log.open('w',encoding='utf-8') as output:
        try:
            subprocess.Popen([sys.executable,str(HERE / 'render_preview_one.py'),str(work.parent),work.name], env=env,
                             stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
                             start_new_session=True, creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
        except OSError as error:
            output.write(str(error)+'\n')


def overflow_report(work, results):
    if not results:
        return None
    reports = work / results.replace('/results/', '/reports/', 1)
    if not reports.resolve().is_relative_to(work):
        return None
    candidates = []
    for file in reports.glob('congestion*.rpt'):
        if re.fullmatch(r'congestion(?:-\d+)?\.rpt', file.name) and not file.is_symlink() and file.is_file():
            stat = file.stat()
            if 0 < stat.st_size <= 64 * 1024**2:
                candidates.append((stat.st_mtime_ns, file))
    return max(candidates)[1] if candidates else None


def prepare(work, stage=None, detail=None):
    if detail is not None and (detail != "full" or stage not in STAGE_ODB):
        raise ValueError("Invalid checkpoint detail request")
    view = work / 'layout-view.json.gz'
    receipt = work / 'layout-view-source.json'
    exporter = HERE / 'export_layout_view.py'
    with exclusive_lock(work / '.layout-view.lock'):
        config = read_json(work / 'input/config.json')
        top = config.get('DESIGN_NAME')
        platform = config.get('PDK') or DEFAULT_PDK
        results = (f'implementation/results/{platform}/{top}/base'
                   if platform in ORFS_PLATFORMS and isinstance(top, str) and re.fullmatch(r'[\w$.-]+', top) else None)
        if stage:
            if stage not in STAGE_ODB or not results:
                raise ValueError('Unknown layout checkpoint')
            odb = source(work, f'{results}/{STAGE_ODB[stage]}.odb')
            if not odb:
                raise ValueError('Missing stage OpenDB checkpoint')
        # A completed signoff stage has a sealed ODB before independent acceptance.
        # Use that ODB for geometry only. It cannot establish a passing verdict.
        artifact = (read_json(work / 'verdict.json').get('artifacts', {}).get('odb')
                    or read_json(work / 'physical-evidence.json').get('artifacts', {}).get('odb') or {})
        if not stage:
            odb = source(work, artifact.get('path'))
        checkpoint = odb if stage else None
        if not odb and results and not stage:
            for name in ('5_route', '5_1_grt', '4_cts', '3_place'):
                checkpoint = source(work, f'{results}/{name}.odb')
                if checkpoint:
                    odb = checkpoint
                    break
        if not odb:
            raise ValueError('No placed or routed OpenDB artifact for this attempt')
        stamp = odb.stat()
        digest = sha(odb)
        source_stamp = f'{stamp.st_mtime_ns}:{stamp.st_size}'
        after_hash = odb.stat()
        if (after_hash.st_mtime_ns, after_hash.st_size) != (stamp.st_mtime_ns, stamp.st_size):
            raise ValueError('Layout evidence changed during export. Retry after the stage completes.')
        metadata = {'checkpointStamp':source_stamp} if stage else {}
        if not checkpoint and artifact.get('sha256') and artifact['sha256'] != digest:
            raise ValueError('OpenDB artifact hash differs from the recorded artifact')
        routed = stage in (None, 'route')
        grt = source(work, f'{results}/5_1_grt.odb') if results and routed else None
        overflow = overflow_report(work, results) if routed else None
        # A mirrored final ODB omits the intermediate global-route database.
        # Its sibling routed checkpoint already carries the bounded GCell grid.
        remote = read_json(work / 'ssh-layout-route-source.json') if routed and not grt else {}
        overlay = None
        if (results and remote.get('geometry') == f'{results}/5_route.odb'
                and (remote.get('congestion') == f'{results}/5_1_grt.odb' or remote.get('overflowSha256'))
                and re.fullmatch(r'layout-data-[0-9a-f]{24}', remote.get('directory', ''))):
            candidate = work / remote['directory'] / 'summary.json'
            if candidate.resolve().is_relative_to(work) and candidate.is_file():
                overlay = candidate
        identity = dict(geometry=odb.relative_to(work).as_posix(), sha256=digest,
                        congestion=grt.relative_to(work).as_posix() if grt else None,
                        congestionSha256=sha(grt) if grt else None,
                        overflow=overflow.relative_to(work).as_posix() if overflow else None,
                        overflowSha256=sha(overflow) if overflow else None, exporter=sha(exporter), image=IMAGE)
        if overlay:
            identity.update(congestion=remote.get('congestion'), congestionSha256=remote.get('congestionSha256'),
                            gridSummarySha256=sha(overlay))
            if not overflow and remote.get('overflowSha256'):
                identity.update(overflow=remote.get('overflow'), overflowSha256=remote['overflowSha256'])
        if read_json(receipt) == identity and view.is_file() and view.stat().st_size > 0:
            return dict(ok=True, **identity)
        key = hashlib.sha256(json.dumps(identity, sort_keys=True, separators=(',', ':')).encode()).hexdigest()[:24]
        directory = f'layout-data-{key}'
        export = work / directory
        if (export / 'summary.json').is_file():
            if not stage and read_json(receipt) != dict(directory=directory, format='json', **identity):
                save(receipt, dict(directory=directory, format='json', **identity))
            return dict(ok=True, directory=directory, format='json', **identity, **metadata)
        if (export / 'summary.json.gz').is_file():
            return dict(ok=True, directory=directory, **identity, **metadata)
        log = work / 'layout-view.log'
        reported = set()

        def monitor():
            with log.open('rb') as stream:
                stream.seek(max(0, log.stat().st_size - 8192))
                matches = re.findall(rb'LAYOUT_PROGRESS=(read-odb|export-geometry|write-pages)', stream.read(8192))
            for phase in matches:
                if phase not in reported:
                    reported.add(phase)
                    progress(phase.decode('ascii'))
            return None

        with TemporaryDirectory(prefix='.layout-view-', dir=work) as staging:
            temporary = Path(staging)
            args = docker(work)[:-1] + [
                '-v', f'{exporter}:/layout-export.py:ro',
                '-e', f'LAYOUT_ODB=/work/{identity["geometry"]}',
                '-e', f'LAYOUT_OUTPUT=/work/{temporary.name}',
            ]
            if grt:
                args += ['-e', f'LAYOUT_GRT_ODB=/work/{identity["congestion"]}']
            if overflow:
                args += ['-e', f'LAYOUT_GRT_REPORT=/work/{identity["overflow"]}']
            if overlay:
                args += ['-e', f'LAYOUT_GRT_VIEW=/work/{overlay.relative_to(work).as_posix()}']
            args += ['--entrypoint', OPENROAD, IMAGE,
                     '-threads', '1', '-exit', '-python', '/layout-export.py']
            progress('start-container')
            result = command(args, log, 1800, monitor=monitor)
            if log.is_file():
                monitor()
            if result.get('returncode') or not (temporary / 'summary.json').is_file():
                raise ValueError('OpenDB export failed. See layout-view.log in this attempt.')
            if (odb.stat().st_mtime_ns != stamp.st_mtime_ns or odb.stat().st_size != stamp.st_size
                    or sha(odb) != digest or grt and sha(grt) != identity['congestionSha256']
                    or overflow and sha(overflow) != identity['overflowSha256']
                    or overlay and sha(overlay) != identity['gridSummarySha256']):
                raise ValueError('Layout evidence changed during export. Retry after the stage completes.')
            publish_path(temporary, export)
            if not stage:
                save(receipt, dict(directory=directory, format='json', **identity))
            return dict(ok=True, directory=directory, format='json', **identity, **metadata)


if __name__ == '__main__':
    try:
        run = Path(sys.argv[1]).resolve()
        work = (run / sys.argv[2]).resolve()
        if not re.fullmatch(r'attempt-\d+', work.name) or work.parent != run:
            raise ValueError('Invalid layout attempt')
        print(json.dumps(prepare(work, *sys.argv[3:])))
    except Exception as error:
        print(json.dumps(dict(ok=False, error=str(error))))
        sys.exit(1)
