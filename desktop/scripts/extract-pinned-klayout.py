"""Verify the complete pinned KLayout archive before placing it in a release guest."""
import argparse
import hashlib
import json
from pathlib import Path
import tarfile


def extract(source, output):
    lock_file = Path(__file__).resolve().parents[1] / 'eda/lvs/klayout-lock.json'
    lock = json.loads(lock_file.read_text())
    if output.is_symlink() or (output.exists() and any(output.iterdir())):
        raise ValueError('KLayout extraction requires a fresh directory')
    with tarfile.open(source) as archive:
        members = archive.getmembers()
        expected = set(lock['files']) | set(lock['links'])
        if len(members) != len(expected) or {item.name for item in members} != expected:
            raise ValueError('KLayout archive differs from the pinned file inventory')
        for item in members:
            if item.name in lock['links']:
                if not item.issym() or item.linkname != lock['links'][item.name]:
                    raise ValueError('KLayout archive contains an unexpected link: ' + item.name)
                continue
            if not item.isfile():
                raise ValueError('KLayout archive contains an unexpected entry: ' + item.name)
            with archive.extractfile(item) as data:
                if hashlib.file_digest(data, 'sha256').hexdigest() != lock['files'][item.name]:
                    raise ValueError('KLayout archive contains unexpected contents: ' + item.name)
        archive.extractall(output, members, filter='data')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive', type=Path)
    parser.add_argument('output', type=Path)
    options = parser.parse_args()
    extract(options.archive, options.output)
