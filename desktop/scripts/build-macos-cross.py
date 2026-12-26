#!/usr/bin/env python3
"""Build both macOS ZIPs locally on Linux/WSL; never claims a Mac runtime test."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import posixpath
import shutil
import stat
import subprocess
import sys
import tempfile
import urllib.request
import zipfile

NODE_VERSION = (Path(__file__).resolve().parents[2] / '.nvmrc').read_text().strip()


def run(args, cwd=None, env=None):
    print('+', ' '.join(str(x) for x in args), flush=True)
    subprocess.run([str(x) for x in args], cwd=cwd, env=env, check=True)


def linux_node(cache):
    name = f'node-v{NODE_VERSION}-linux-x64'
    dest = cache / name
    if not (dest / 'bin/node').exists():
        base = f'https://nodejs.org/dist/v{NODE_VERSION}/'
        with urllib.request.urlopen(base+'SHASUMS256.txt', timeout=60) as response:
            sums = response.read().decode()
        expected = next(line.split()[0] for line in sums.splitlines() if line.endswith(' '+name+'.tar.xz'))
        archive = cache / (name+'.tar.xz')
        urllib.request.urlretrieve(base+archive.name, archive)
        if hashlib.file_digest(archive.open('rb'), 'sha256').hexdigest() != expected:
            raise RuntimeError('Linux Node download checksum mismatch')
        run(['tar','-xJf',archive,'-C',cache])
    return dest / 'bin'


def cached_electron(desktop, arch, cache=None):
    """Reuse original Electron downloads only after checking the pinned npm hashes.

    electron-builder may use a different URL-derived cache key than @electron/get.
    Unzip preserves framework symlinks; an old packaged app is never the input.
    """
    package = desktop.parent/'node_modules/electron'
    version = json.loads((package/'package.json').read_text())['version']
    name = f'electron-v{version}-darwin-{arch}.zip'
    expected = json.loads((package/'checksums.json').read_text()).get(name)
    if not expected:
        raise RuntimeError('Pinned Electron checksum missing: '+name)
    cache = cache or Path.home()/'.cache/electron'
    for archive in sorted(cache.glob('*/'+name)):
        with archive.open('rb') as stream:
            actual = hashlib.file_digest(stream, 'sha256').hexdigest()
        if actual != expected:
            continue
        runtime = desktop/'.runtime'
        runtime.mkdir(parents=True, exist_ok=True)
        dest = Path(tempfile.mkdtemp(prefix='electron-'+arch+'-', dir=runtime))
        run(['unzip', '-q', archive, '-d', dest])
        print(f'Using checksum-verified Electron cache: {archive}', flush=True)
        return dest
    return None


def verify_zip(file, version):
    root = 'ChipGO.app/'
    with zipfile.ZipFile(file) as archive:
        bad = archive.testzip()
        if bad:
            raise RuntimeError('ZIP CRC failure: '+bad)
        info = plistlib.loads(archive.read(root+'Contents/Info.plist'))
        if info['CFBundleShortVersionString'] != version:
            raise RuntimeError('Wrong application version in ZIP')
        for name in [root+'Contents/MacOS/ChipGO', root+'Contents/Resources/host-runtime/node']:
            if not (archive.getinfo(name).external_attr >> 16) & 0o111:
                raise RuntimeError('ZIP lost executable permissions: '+name)
        current = root+'Contents/Frameworks/Electron Framework.framework/Versions/Current'
        if not stat.S_ISLNK(archive.getinfo(current).external_attr >> 16) or archive.read(current) != b'A':
            raise RuntimeError('ZIP lost Electron framework symlink')
        for item in archive.infolist():
            if not item.filename.startswith(root) or '..' in item.filename.split('/'):
                raise RuntimeError('Unexpected ZIP path: '+item.filename)
            if stat.S_ISLNK(item.external_attr >> 16):
                target = archive.read(item).decode()
                resolved = posixpath.normpath(posixpath.join(posixpath.dirname(item.filename),target))
                if not resolved.startswith(root):
                    raise RuntimeError('ZIP symlink escapes app: '+item.filename)


def archive_app(app, destination):
    # electron-builder's Linux 7zip path dereferences framework links. Preserve
    # Unix modes and symlink payloads explicitly instead of shipping that archive.
    with zipfile.ZipFile(destination, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6, strict_timestamps=False) as archive:
        def walk(item):
            name = item.relative_to(app.parent).as_posix()
            if item.is_symlink():
                if not item.resolve().is_relative_to(app.resolve()):
                    raise RuntimeError('Application symlink escapes bundle: '+name)
                info = zipfile.ZipInfo(name)
                info.create_system = 3
                info.external_attr = (stat.S_IFLNK | 0o777) << 16
                archive.writestr(info, os.readlink(item))
            elif item.is_dir():
                archive.write(item,name+'/')
                for child in sorted(item.iterdir()):
                    walk(child)
            else:
                archive.write(item,name)
        walk(app)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source-desktop', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--arch', choices=['x64','arm64','both'], default='both')
    parser.add_argument('--resume-desktop', type=Path, help='Reuse one completed isolated app; all current source and binary checks still run')
    args = parser.parse_args()
    if sys.platform != 'linux' or os.uname().machine != 'x86_64':
        raise SystemExit('Run in Linux x64 / WSL. On Apple Silicon, use npm run dist:macos:arm64 and test-package.mjs')
    source = args.source_desktop.resolve()
    pkg = json.loads((source/'package.json').read_text())
    version = pkg['version']
    # Generate the DSH client and preload bundles before cross-packaging.
    for item in ['../plugins/dsh/workbench/lib/client.js', 'src/preload.bundle.cjs', '.runtime/chipgo-workbench/package.json']:
        if not (source/item).is_file():
            raise RuntimeError('Build the UI before cross-packaging: '+item)
    cache = Path.home()/'.cache/eda-local-build'
    cache.mkdir(parents=True, exist_ok=True)
    node_bin = linux_node(cache)
    env = dict(os.environ, PATH=str(node_bin)+os.pathsep+os.environ['PATH'], EDA_CROSS_MACOS='1', CSC_IDENTITY_AUTO_DISCOVERY='false')
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    for arch in ['x64','arm64'] if args.arch == 'both' else [args.arch]:
        if args.resume_desktop:
            desktop = args.resume_desktop.resolve()
            if args.arch == 'both' or not desktop.is_relative_to(cache.resolve()):
                raise RuntimeError('Resume requires one architecture and a build inside the local cache')
        else:
            work = Path(tempfile.mkdtemp(prefix=f'v{version}-{arch}-',dir=cache))
            desktop = work/'desktop'
        print(f'Isolated {arch} build directory: {desktop}', flush=True)
        if not args.resume_desktop:
            exclude = shutil.ignore_patterns('node_modules', '.runtime', '.env*', '*.log', 'evidence', '__pycache__')
            for name in ['desktop', 'core', 'engine', 'plugins', 'toolchain']:
                shutil.copytree(source.parent/name, work/name, ignore=exclude)
            for name in ['package.json', 'package-lock.json', '.nvmrc']:
                shutil.copy2(source.parent/name, work/name)
            shutil.copytree(source/'.runtime/parser-deps',desktop/'.runtime/parser-deps')
            shutil.copytree(source/'.runtime/chipgo-workbench',desktop/'.runtime/chipgo-workbench')
            # Build tools (including esbuild) run on Linux. The independent DSH
            # install in beforePack selects Darwin native dependencies for arch.
            run(['npm','ci','--ignore-scripts','--include=optional','--no-audit','--no-fund'],work,env)
            electron = cached_electron(desktop, arch)
            extra = [f'--config.electronDist={electron}'] if electron else []
            run(['node','../node_modules/electron-builder/cli.js','--mac','dir',f'--{arch}','--publish','never',*extra],desktop,env)
        release = desktop/pkg['build']['directories']['output']
        app = release/('mac-arm64' if arch == 'arm64' else 'mac')/'ChipGO.app'
        run(['node',source/'scripts/verify-package.mjs',app,'--cross-macos',arch],desktop,env)
        name = f'ChipGO-{version}-macOS-{arch}.zip'
        archive_app(app,release/name)
        verify_zip(release/name,version)
        shutil.copy2(release/name,output/name)
        with (output/name).open('rb') as handle:
            digest = hashlib.file_digest(handle,'sha256').hexdigest()
        (output/f'SHA256SUMS-macOS-{arch}.txt').write_text(f'{digest}  {name}\n')
        print(f'Validated {name}: SHA256={digest}; macOS execution NOT tested',flush=True)


if __name__ == '__main__':
    main()
