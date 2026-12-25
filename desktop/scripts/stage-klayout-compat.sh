#!/usr/bin/env bash
# Copy the embedded-language runtime from a verified ChipGO Ubuntu volume.
set -euo pipefail
archive=$1
destination=$2
digest=${CHIPGO_KLAYOUT_COMPAT_SHA256:?Set the SHA-256 from the verified toolchain manifest}
[[ "$digest" =~ ^[a-f0-9]{64}$ ]]
printf '%s  %s\n' "$digest" "$archive" | sha256sum --check --status
python3 - "$archive" "$destination" <<'PY'
import copy
from pathlib import Path, PurePosixPath
import sys
import tarfile

with tarfile.open(sys.argv[1]) as archive:
    destination = Path(sys.argv[2])
    if destination.exists() or destination.is_symlink():
        raise ValueError('KLayout compatibility destination must be fresh')
    prefix = PurePosixPath('klayout/compat')
    entries = []
    for entry in archive.getmembers():
        name = PurePosixPath(entry.name)
        if not name.is_relative_to(prefix) or name == prefix:
            continue
        member = copy.copy(entry)
        member.name = str(name.relative_to(prefix))
        entries.append(member)
    if not entries:
        raise ValueError('The verified volume is missing KLayout compatibility libraries')
    archive.extractall(destination, entries, filter='data')
PY
