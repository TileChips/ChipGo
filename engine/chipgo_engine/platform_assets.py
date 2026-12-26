"""Read-only assets supplied alongside the pinned implementation image."""
import shutil
import tarfile

from common import HERE, TECHNOLOGY, sha


def rule_bundle():
    bundle = TECHNOLOGY.get('signoffBundle')
    if not bundle:
        return None
    path = HERE / bundle['file']
    if sha(path) != bundle['sha256']:
        raise ValueError('Physical verification bundle does not match its lock: ' + path.name)
    return path


def unpack_rules(out):
    archive = rule_bundle()
    if archive is None:
        return None
    files = TECHNOLOGY['signoffBundle']['members']
    root = out / 'platform-rules'
    root.mkdir()
    with tarfile.open(archive, 'r:gz') as tar:
        members = tar.getmembers()
        if len(members) != len(files) or {entry.name for entry in members} != set(files):
            raise ValueError('Physical verification bundle has unexpected contents')
        for member in members:
            target = root / member.name
            if not member.isfile() or not target.resolve().is_relative_to(root.resolve()):
                raise ValueError('Invalid physical verification asset: ' + member.name)
            target.parent.mkdir(parents=True, exist_ok=True)
            with tar.extractfile(member) as source, target.open('xb') as stream:
                shutil.copyfileobj(source, stream)
            if sha(target) != files[member.name]:
                raise ValueError('Physical verification asset does not match its lock: ' + member.name)
    return root
