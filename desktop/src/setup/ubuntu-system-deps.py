"""Install authenticated system dependencies with the installation mode's network policy."""
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory


def packages_to_install(packages):
    selected = []
    names = set()
    for package in packages:
        fields = subprocess.check_output(
            ['/usr/bin/dpkg-deb', '-f', str(package), 'Package', 'Architecture', 'Version'],
            text=True,
        )
        metadata = dict(line.split(': ', 1) for line in fields.splitlines())
        name, arch, version = (metadata[key] for key in ('Package', 'Architecture', 'Version'))
        if not re.fullmatch(r'[a-z0-9][a-z0-9+.-]+', name) or arch not in ('amd64', 'all'):
            raise RuntimeError('Unexpected Ubuntu package identity')
        if name in names:
            raise RuntimeError('Duplicate package in Ubuntu dependency volume')
        names.add(name)
        query = name if arch == 'all' else f'{name}:{arch}'
        current = subprocess.run(
            ['/usr/bin/dpkg-query', '-W', '-f=${Status}\t${Version}', query],
            capture_output=True, text=True,
        )
        status, _, current_version = current.stdout.partition('\t')
        if (current.returncode == 0 and status == 'install ok installed' and current_version
                and subprocess.run(['/usr/bin/dpkg', '--compare-versions', current_version, 'ge', version]).returncode == 0):
            continue
        selected.append(str(package))
    return selected


def check_or_install(archive, size, expected, mode, *, check_only=False):
    if ((not check_only and os.geteuid() != 0)
            or not re.fullmatch(r'[a-f0-9]{64}', expected) or mode not in ('online', 'offline')):
        raise RuntimeError('Ubuntu setup needs an authorized package installation')
    os_release = dict((key, value.strip('"')) for key, value in
                      (line.split('=', 1) for line in Path('/etc/os-release').read_text().splitlines()
                       if line and not line.startswith('#') and '=' in line))
    if os_release.get('ID') != 'ubuntu' or os_release.get('VERSION_ID') != '26.04':
        raise RuntimeError('This dependency volume supports Ubuntu 26.04 LTS')
    with TemporaryDirectory(prefix='chipgo-ubuntu-', dir='/var/tmp') as folder:
        scratch = Path(folder)
        scratch.chmod(0o755)
        sealed = scratch / 'volume.tar'
        digest = hashlib.sha256()
        total = 0
        with open(archive, 'rb') as source, sealed.open('xb') as target:
            for chunk in iter(lambda: source.read(1024**2), b''):
                total += len(chunk)
                if total > size:
                    raise RuntimeError('The Ubuntu dependency volume exceeds its signed size')
                digest.update(chunk)
                target.write(chunk)
        if total != size or digest.hexdigest() != expected:
            raise RuntimeError('The Ubuntu dependency volume differs from the signed archive')
        packages = []
        with tarfile.open(sealed, 'r:') as tar:
            for member in tar:
                name = member.name
                if not member.isfile() or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9.+~_-]*\.deb', name):
                    raise RuntimeError('Only flat Debian package files are accepted')
                if len(packages) >= 256:
                    raise RuntimeError('Too many Ubuntu system packages')
                package = scratch / name
                with tar.extractfile(member) as source, package.open('xb') as target:
                    shutil.copyfileobj(source, target)
                package.chmod(0o644)
                packages.append(str(package))
        if not packages:
            raise RuntimeError('No Ubuntu dependencies were provided')
        pending = packages_to_install(packages)
        if check_only:
            return 10 if pending else 0
        if pending:
            network = ['--no-download'] if mode == 'offline' else ['-o', 'Acquire::Retries=3']
            subprocess.run(['/usr/bin/apt-get', '-q', '-y', '--no-remove', *network,
                            '-o', 'Dpkg::Use-Pty=0', 'install', *pending],
                           env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'DEBIAN_FRONTEND': 'noninteractive'},
                           check=True)
        return 0


if __name__ == '__main__':
    sys.exit(check_or_install(sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4],
                              check_only=sys.argv[5:] == ['--check']))
