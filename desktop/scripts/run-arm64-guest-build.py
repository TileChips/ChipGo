"""Execute ARM64 guest build commands without registering a host binfmt handler."""
import ctypes
import os
from pathlib import Path
import subprocess
import sys
import tempfile


CLONE_NEWUSER = 0x10000000
CLONE_NEWNS = 0x00020000
ELF_MAGIC = r'\x7f\x45\x4c\x46\x02\x01\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x02\x00\xb7\x00'
ELF_MASK = r'\xff\xff\xff\xff\xff\xff\xff\x00\xff\xff\xff\xff\xff\xff\xff\xff\xfe\xff\xff\xff'


def run_in_mount_namespace(interpreter, command):
    with tempfile.TemporaryDirectory(prefix='chipgo-arm-binfmt-') as directory:
        mount = Path(directory)
        subprocess.run(['mount','-t','binfmt_misc','binfmt_misc',directory], check=True)
        try:
            if {entry.name for entry in mount.iterdir()} != {'register','status'}:
                raise RuntimeError('Expected a private binary-format namespace')
            record = f':chipgo-arm64:M::{ELF_MAGIC}:{ELF_MASK}:{interpreter}:F'
            (mount / 'register').write_text(record)
            return subprocess.run(command).returncode
        finally:
            subprocess.run(['umount',directory], check=True)


def build(interpreter, command):
    if os.geteuid() != 0 or not os.access(interpreter, os.X_OK):
        raise RuntimeError('Build setup requires root and a static ARM64 emulator')
    ready_read, ready_write = os.pipe()
    mapped_read, mapped_write = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.close(ready_read)
        os.close(mapped_write)
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.unshare(CLONE_NEWUSER) != 0:
            raise OSError(ctypes.get_errno(), 'Unable to create a build user namespace')
        os.write(ready_write, b'r')
        os.close(ready_write)
        if os.read(mapped_read, 1) != b'm':
            return 1
        os.close(mapped_read)
        os.setgroups([])
        if libc.unshare(CLONE_NEWNS) != 0:
            raise OSError(ctypes.get_errno(), 'Unable to isolate the build mounts')
        subprocess.run(['mount','--make-rprivate','/'], check=True)
        return run_in_mount_namespace(interpreter, command)
    os.close(ready_write)
    os.close(mapped_read)
    try:
        if os.read(ready_read, 1) != b'r':
            raise RuntimeError('Could not initialize the build user namespace')
        for name in ('uid_map','gid_map'):
            Path(f'/proc/{pid}/{name}').write_text('0 0 65536')
        os.write(mapped_write, b'm')
    finally:
        os.close(ready_read)
        os.close(mapped_write)
        status = os.waitpid(pid, 0)[1]
    return os.waitstatus_to_exitcode(status)


if __name__ == '__main__':
    if len(sys.argv) < 3:
        raise SystemExit('Usage: run-arm64-guest-build.py <qemu-aarch64-static> <command> [args ...]')
    result = build(str(Path(sys.argv[1]).resolve(strict=True)), sys.argv[2:])
    raise SystemExit(result if result >= 0 else 128 - result)
