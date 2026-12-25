"""Export the locked ORFS and simulator images as one offline Docker archive."""
import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
from tempfile import NamedTemporaryFile


IMAGE_ID = re.compile(r'sha256:[0-9a-f]{64}')


def inspect(reference):
    result = subprocess.run(['docker', 'image', 'inspect', reference], capture_output=True,
                            text=True, timeout=30, check=True)
    rows = json.loads(result.stdout)
    if len(rows) != 1:
        raise RuntimeError(f'Ambiguous local image: {reference}')
    return rows[0]


def locked_images(lock):
    references = (lock['image_id'], lock['simulation_image'])
    expected = (lock['image_id'], lock['simulation_image_id'])
    images = [inspect(reference) for reference in references]
    for image, image_id in zip(images, expected):
        if not IMAGE_ID.fullmatch(image_id) or image['Id'] != image_id:
            raise RuntimeError('The local image does not match its locked identity')
        if image['Os']+'/'+image['Architecture'] != lock['architecture']:
            raise RuntimeError('The local image architecture differs from the lock')
    if lock.get('distribution',{}).get('simulationBuild'):
        base, simulation = [image['RootFS']['Layers'] for image in images]
        if not base or simulation[:len(base)] != base:
            raise RuntimeError('The simulator image is not based on the locked ORFS image')
    return references, expected


def check_archive(file, expected, simulation_tag):
    targets = {'blobs/sha256/' + image_id.split(':', 1)[1]: image_id for image_id in expected}
    verified = set()
    index = None
    with tarfile.open(file, mode='r|gz') as archive:
        for entry in archive:
            name = entry.name.removeprefix('./')
            if name != 'index.json' and name not in targets:
                continue
            if not entry.isfile() or entry.size > 8 * 1024 ** 2:
                raise RuntimeError('Invalid Docker archive metadata entry')
            data = archive.extractfile(entry).read()
            if name == 'index.json' and index is None:
                index = json.loads(data)
            elif name in targets and targets[name] not in verified:
                digest = 'sha256:' + hashlib.sha256(data).hexdigest()
                if digest != targets[name]:
                    raise RuntimeError('Docker archive contents do not match the locked image ID')
                verified.add(digest)
            else:
                raise RuntimeError('Duplicate Docker archive metadata entry')
    # Docker's containerd store uses the OCI manifest or index as the image
    # identity. The legacy Docker manifest points to configs instead.
    manifests = (index or {}).get('manifests', [])
    if verified != set(expected) or {row['digest'] for row in manifests} != verified:
        raise RuntimeError('Docker archive OCI targets do not match the lock')
    simulator_names = {simulation_tag, 'docker.io/' + simulation_tag}
    if not any(row['digest'] == expected[1] and simulator_names.intersection(
            row.get('annotations', {}).get(key) for key in
            ('io.containerd.image.name', 'org.opencontainers.image.ref.name')) for row in manifests):
        raise RuntimeError('Docker archive lost the simulator tag')


def export(lock, output):
    if output.exists():
        raise FileExistsError('Choose a new output path for the release archive')
    output.parent.mkdir(parents=True, exist_ok=True)
    references, expected = locked_images(lock)
    print('Exporting the two locked images with shared layers', flush=True)
    with NamedTemporaryFile(dir=output.parent, prefix='.orfs-export-', delete=False) as scratch:
        work = Path(scratch.name)
        try:
            with subprocess.Popen(['docker', 'image', 'save', *references], stdout=subprocess.PIPE) as docker:
                try:
                    with gzip.GzipFile(filename='', fileobj=scratch, mode='wb', compresslevel=1, mtime=0) as stream:
                        shutil.copyfileobj(docker.stdout, stream, length=1024 ** 2)
                except BaseException:
                    docker.kill()
                    raise
                if docker.wait():
                    raise RuntimeError('Docker could not export the release images')
            scratch.flush()
            os.fsync(scratch.fileno())
            print('Verifying image identities inside the offline archive', flush=True)
            check_archive(work, expected, lock['simulation_image'])
            with work.open('rb') as archive:
                digest = hashlib.file_digest(archive, 'sha256').hexdigest()
            result = {'name': output.name, 'sha256': digest, 'size': work.stat().st_size, 'images': expected}
            os.link(work, output)
            print(json.dumps(result), flush=True)
        finally:
            work.unlink(missing_ok=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    lock = json.loads((Path(__file__).resolve().parents[1] / 'eda' / 'orfs-lock.json').read_text())
    export(lock, args.output)
