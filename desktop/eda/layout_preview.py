"""One serialized, hash-bound preview of a verified GDS (not acceptance)."""
from contextlib import contextmanager
import json
import re
import uuid
from pathlib import Path
from toolchain import KLAYOUT
from common import IMAGE, ORFS_PLATFORMS, PLATFORM, PLATFORM_DIR, command, docker, read, save, sha


def die_from_def(work, gds):
    """Use the matching DEF die outline when the GDS stream has one."""
    for file in (gds.with_suffix('.def'), work / '6_final.def'):
        if not file.resolve().is_relative_to(work.resolve()) or not file.is_file():
            continue
        with file.open('rb') as stream:
            header = stream.read(256*1024)
        units = re.search(rb'UNITS\s+DISTANCE\s+MICRONS\s+(\d+)\s*;', header)
        area = re.search(rb'DIEAREA\s+(.*?)\s*;', header, re.S)
        if not units or not area or not int(units[1]):
            continue
        corners = re.findall(rb'\(\s*(-?\d+)\s+(-?\d+)\s*\)', area[1])
        if len(corners) < 2:
            continue
        xs, ys = zip(*[(int(x) / int(units[1]), int(y) / int(units[1])) for x,y in corners])
        if min(xs) < max(xs) and min(ys) < max(ys):
            return [min(xs),min(ys),max(xs),max(ys)]
    return None


@contextmanager
def preview_lock(file):
    with file.open('a+b') as lock:
        try:
            import fcntl
        except ImportError:  # Windows unit tests; real EDA runs in WSL.
            import msvcrt
            # Windows allows locking past EOF. Writing a sentinel before
            # acquisition races a process that already holds the byte lock.
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
            try:
                yield
            finally:
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield


def render_preview(work, tag, gds, timeout=180, progress=None):
    work = Path(work)
    source = (work / gds).resolve()
    source.relative_to(work.resolve())
    digest = sha(source)
    renderer_digest = sha(Path(__file__).with_name('render_layout.py'))
    image = work / 'layout.png'
    receipt = work / 'layout-preview.json'
    die = die_from_def(work,source)
    with preview_lock(work / '.layout-preview.lock'):
        try:
            cached = json.loads(receipt.read_text())
        except (OSError, ValueError):
            cached = {}
        if cached.get('gds_sha256') == digest and cached.get('renderer_sha256') == renderer_digest and cached.get('def_die_um') == die and image.is_file() and image.stat().st_size > 8:
            return {**cached, 'reused': True}
        log = work / 'layout-preview.log'
        nonce=uuid.uuid4().hex[:8]
        name = 'eda-preview-' + tag + '-' + nonce
        temporary=work / ('.layout-' + nonce + '.png')
        metadata = temporary.with_suffix('.png.json')
        config=work/'input/config.json'
        platform=(read(config).get('PDK') if config.is_file() else None) or PLATFORM
        layers=PLATFORM_DIR.parent/platform/ORFS_PLATFORMS[platform]['files']['layers']
        argv = docker(work, name)[:-1] + ['-e', 'QT_QPA_PLATFORM=offscreen', '-e', f'DEMO_GDS=/work/{gds}',
            '-e', f'DEMO_PNG=/work/{temporary.name}', '-e', f'DEMO_LYP={layers.as_posix()}',
            '-e', f'DEMO_DIE={json.dumps(die,separators=(",",":"))}',
            '--entrypoint', KLAYOUT, IMAGE, '-z', '-r', '/repo/desktop/eda/render_layout.py']
        if progress:
            progress('render-gds')
        try:
            result = command(argv, log, timeout)
            valid = False
            if result.get('returncode') == 0 and temporary.is_file():
                with temporary.open('rb') as stream:
                    valid = stream.read(8) == b'\x89PNG\r\n\x1a\n'
            detail = dict(ok=valid, returncode=result.get('returncode'), layout=valid, reused=False,
                          log=str(log), gds_sha256=digest, renderer_sha256=renderer_digest, def_die_um=die)
            if valid:
                if sha(source) != digest:
                    raise ValueError('GDS evidence changed during rendering')
                if metadata.is_file():
                    detail.update(read(metadata))
                temporary.replace(image)
                save(receipt, detail)
            else:
                detail['error'] = log.read_text(errors='replace')[-1500:] if log.exists() else 'Layout preview did not produce a PNG'
            return detail
        finally:
            temporary.unlink(missing_ok=True)
            metadata.unlink(missing_ok=True)
