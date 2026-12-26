"""Regenerate a specification oracle in a pinned container with no DUT mount."""
import shutil
import subprocess
import uuid
from pathlib import Path
from common import IMAGE, command, manifest_path, read, sha
from resources import resource_policy, docker_resources


def qualify_model(inputs, output, timeout=None):
    assets = Path(inputs)/'_acceptance'
    manifest = read(assets/'reference.json')
    task = read(Path(inputs)/'task-requirements.json')
    definition=task['requirements']['definition']
    specification=manifest.get('specification')
    if (manifest.get('schema') != 1 or manifest.get('basis') != 'specification' or
            manifest.get('expected_values') != 'independent-model' or
            not isinstance(specification,dict) or any(specification.get(k)!=definition.get(k)
                for k in ('functionalSpec','interfaceSpec'))):
        raise ValueError('REFERENCE_SPECIFICATION_MISMATCH')
    model = manifest.get('model')
    def local(name):
        if not isinstance(name,str) or Path(name).is_absolute() or '..' in name.replace('\\','/').split('/'):
            raise ValueError('REFERENCE_MODEL_PATH_INVALID')
        p = (assets/name).resolve()
        if not p.is_relative_to(assets.resolve()) or not p.is_file():
            raise ValueError('REFERENCE_MODEL_PATH_INVALID')
        return p
    if not isinstance(model, str) or not model.endswith('.py'):
        raise ValueError('REFERENCE_MODEL_MISSING')
    if not isinstance(manifest.get('spec_files'),list) or not manifest['spec_files']: raise ValueError('REFERENCE_PROVENANCE_MISSING')
    contract = read(assets/'acceptance.json')
    data = contract.get('data_files')
    if not isinstance(data, dict) or not data: raise ValueError('REFERENCE_VECTORS_REQUIRED')
    # Stage only model and specification files. The precomputed expected values,
    # DUT, testbench and other sessions are not present in the generator mount.
    expected = {target: local(source) for target, source in data.items()}
    excluded = {*expected.values(), local(contract['testbench'])}
    model_root = output/'model'; model_root.mkdir(parents=True)
    for name in [model, *manifest['spec_files']]:
        source = local(name)
        if source in excluded:
            raise ValueError('REFERENCE_MODEL_INPUT_OVERLAPS_EXPECTED_DATA')
        target = model_root/name; target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
    generated = output/'generated'; generated.mkdir()
    cname = 'eda-reference-'+uuid.uuid4().hex
    argv = ['docker','run','--name',cname,'--network','none','--read-only',
            '--cap-drop=ALL','--security-opt','no-new-privileges','--pids-limit','128',
            *docker_resources(resource_policy()), '--tmpfs','/tmp:rw,nosuid,size=128m',
            '-v',str(model_root.resolve())+':/reference:ro','-v',str(generated.resolve())+':/out:rw',
            '-w','/reference','--entrypoint','python3',IMAGE,'/reference/'+model,'--output','/out']
    try:
        execution = command(argv,output/'generator.log',timeout=timeout or 300)
    finally:
        subprocess.run(['docker','rm','-f',cname],capture_output=True,timeout=20)
    if execution['returncode'] != 0: raise ValueError('REFERENCE_MODEL_EXECUTION_FAILED')
    hashes = {}
    for target, source in expected.items():
        # Older contracts may spell a nested output as ./data/vectors.hex.
        relative = Path(target).as_posix()
        try:
            p = manifest_path(generated, relative)
        except ValueError as error:
            raise ValueError('REFERENCE_MODEL_VECTOR_MISMATCH: '+target) from error
        if p != generated.resolve()/relative or not p.is_file():
            raise ValueError('REFERENCE_MODEL_VECTOR_MISMATCH: '+target)
        digest = sha(p)
        if digest != sha(source):
            raise ValueError('REFERENCE_MODEL_VECTOR_MISMATCH: '+target)
        hashes[target] = digest
    return dict(passed=True,kind='specification-model-regeneration',vectors=hashes,
                model_sha256=sha(local(model)),dut_mounted=False,network='none',
                scope='Reproducibility and fault sensitivity; not proof of specification completeness')
