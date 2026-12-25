"""Build the Ubuntu desktop runtime archive from the authenticated WSL build."""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import tarfile
from tempfile import NamedTemporaryFile


DOCKER_PROGRAMS = (
    'docker', 'dockerd', 'docker-init', 'docker-proxy', 'containerd',
    'containerd-shim-runc-v2', 'runc',
)
ROOTLESS_SHA256 = '8eb00d61b5e78ffc0dcd628f056389b5859cc61d6fe3ce17b4a3a4b08143c8a5'
KLAYOUT_PREFIX = './usr/local/lib/chipmind/klayout/'
KLAYOUT_LOCK = Path(__file__).resolve().parents[1] / 'eda/lvs/klayout-lock.json'


class HashedOutput:
    def __init__(self, file):
        self.file = file
        self.digest = hashlib.sha256()

    def write(self, data):
        self.digest.update(data)
        return self.file.write(data)


def add_bytes(archive, name, data, mode=0o644):
    member = tarfile.TarInfo(name)
    member.size = len(data)
    member.mode = mode
    archive.addfile(member, io.BytesIO(data))


def assemble(wsl, rootless, output):
    rootfs = wsl / 'wsl-rootfs.tar'
    sums = {name: digest for digest, name in
            (line.split(maxsplit=1) for line in (wsl / 'SHA256SUMS').read_text().splitlines())}
    script = rootless.read_bytes()
    if hashlib.sha256(script).hexdigest() != ROOTLESS_SHA256:
        raise ValueError('Rootless startup script differs from the pinned Moby source')
    lock = json.loads(KLAYOUT_LOCK.read_text())
    if output.exists():
        raise FileExistsError(output)
    with rootfs.open('rb') as source, NamedTemporaryFile(dir=output.parent, delete=False) as staged:
        scratch = Path(staged.name)
        try:
            if hashlib.file_digest(source, 'sha256').hexdigest() != sums.get(rootfs.name):
                raise ValueError('WSL filesystem differs from its build receipt')
            source.seek(0)
            sink = HashedOutput(staged)
            with tarfile.open(fileobj=source, mode='r:') as guest, tarfile.open(fileobj=sink, mode='w|') as runtime:
                for name in DOCKER_PROGRAMS:
                    member = guest.getmember('./usr/bin/' + name)
                    if not member.isfile() or not (member.mode & 0o111):
                        raise ValueError('Missing packaged Docker program: ' + name)
                    member.name = 'bin/' + name
                    with guest.extractfile(member) as content:
                        runtime.addfile(member, content)
                add_bytes(runtime, 'bin/dockerd-rootless.sh', script, 0o755)
                add_bytes(runtime, 'bin/python3', b'#!/bin/sh\nexec /usr/bin/python3 "$@"\n', 0o755)
                for name, digest in sorted(lock['files'].items()):
                    member = guest.getmember(KLAYOUT_PREFIX + name)
                    if not member.isfile():
                        raise ValueError('KLayout file differs from its lock: ' + name)
                    with guest.extractfile(member) as content:
                        if hashlib.file_digest(content, 'sha256').hexdigest() != digest:
                            raise ValueError('KLayout hash differs from its lock: ' + name)
                        content.seek(0)
                        member.name = 'klayout/' + name
                        runtime.addfile(member, content)
                for name, target in sorted(lock['links'].items()):
                    member = guest.getmember(KLAYOUT_PREFIX + name)
                    if not member.issym() or member.linkname != target:
                        raise ValueError('KLayout link differs from its lock: ' + name)
                    member.name = 'klayout/' + name
                    runtime.addfile(member)
                for package in ('docker.io', 'containerd', 'runc'):
                    with guest.extractfile('./usr/share/doc/' + package + '/copyright') as license_file:
                        add_bytes(runtime, 'licenses/' + package + '.copyright', license_file.read())
                klayout_source = KLAYOUT_LOCK.parents[3] / 'toolchain/klayout'
                for name in ('LICENSE','COPYRIGHT'):
                    add_bytes(runtime, 'licenses/klayout.' + name, (klayout_source / name).read_bytes())
            staged.flush()
            os.fsync(staged.fileno())
            staged.close()
            os.link(scratch, output)
            print(f'{sink.digest.hexdigest()}  {output.name}')
        finally:
            scratch.unlink()


if __name__ == '__main__':
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument('--wsl-build', required=True, type=Path)
    args.add_argument('--rootless-script', required=True, type=Path)
    args.add_argument('--output', required=True, type=Path)
    options = args.parse_args()
    assemble(options.wsl_build, options.rootless_script, options.output)
