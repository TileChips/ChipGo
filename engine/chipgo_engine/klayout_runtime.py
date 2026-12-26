"""Resolve the independently pinned LVS binary and its complete plugin bundle."""
import os
from pathlib import Path
from common import HERE, RUNTIME, read, sha, PINS


def bundle():
    configured=os.environ.get('CHIPGO_KLAYOUT_ROOT')
    root=Path(configured).expanduser() if configured else RUNTIME/'toolchain'/'klayout'
    # Pre-upgrade managed guests may still have the original signed bundle.
    if configured == '/usr/local/lib/chipgo/klayout' and not root.exists():
        previous = Path('/usr/local/lib/chipmind/klayout')
        if previous.is_dir():
            root = previous
    digest=PINS.get('lvsBundleSha256')
    if not digest:
        return root.resolve(), HERE/'lvs/klayout-lock.json'
    if len(digest)!=64 or not all(c in '0123456789abcdef' for c in digest):
        raise ValueError('Invalid KLayout lock digest')
    root=root.with_name('klayout-'+digest).resolve()
    file=root/'klayout-lock.json'
    if sha(file)!=digest:
        raise ValueError('KLayout bundle identity changed')
    return root,file


def command():
    root,file=bundle()
    lock=read(file)
    if 'klayout' not in lock['files']:
        raise ValueError('Missing KLayout executable pin')
    for relative,target in lock.get('links',{}).items():
        file=root/relative
        if not file.is_symlink() or os.readlink(file)!=target:
            raise ValueError('Pinned KLayout library link changed: '+relative)
    for relative,digest in lock['files'].items():
        file=(root/relative).resolve()
        if not file.is_relative_to(root.resolve()) or not file.is_file() or sha(file)!=digest:
            raise ValueError('Pinned KLayout bundle missing or changed: '+relative)
    libraries=[root]
    # The signed bundle includes Python bytecode. Embedded Python may read these
    # files, but it must not regenerate them in the user-owned Ubuntu installation.
    settings=['QT_QPA_PLATFORM=offscreen', 'PYTHONDONTWRITEBYTECODE=1']
    compat=root/'compat'/'usr'
    if compat.is_dir():
        libraries.extend(sorted((compat/'lib').glob('*-linux-gnu')))
        ruby_paths=[folder for lib in [compat/'lib',*libraries[1:]]
                    for folder in sorted((lib/'ruby').glob('*')) if folder.is_dir()]
        settings.extend(('KLAYOUT_PYTHONHOME='+str(compat), 'RUBYLIB='+os.pathsep.join(map(str,ruby_paths))))
    return ['env','LD_LIBRARY_PATH='+os.pathsep.join(map(str,libraries)),*settings,str(root/'klayout'),'-b']
