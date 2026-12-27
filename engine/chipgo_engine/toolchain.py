"""Immutable ORFS runtime configuration shared by engine commands and diagnostic helpers."""
import base64
import json
import os
from pathlib import Path
import re


def safe_path(value):
    return (isinstance(value, str) and re.fullmatch(r'/(?:[\w+.-]+/)*[\w+.-]+', value)
            and not {'.','..'}.intersection(value.split('/')))


def load_lock(file):
    encoded = os.getenv('CHIPGO_TOOLCHAIN_B64')
    lock = json.loads(base64.b64decode(encoded, validate=True)) if encoded else json.loads(file.read_text(encoding='utf-8'))
    if not safe_path(lock['root']) or lock['architecture'] not in ('linux/amd64','linux/arm64'):
        raise ValueError('Invalid toolchain root or architecture')
    fields = {'image','image_id','root','architecture','tools','targets','reports','metricKeys',
              'scripts','checkpoints','platformHashes','requires','build'}
    if set(lock) - fields or not re.fullmatch(r'sha256:[a-f0-9]{64}', lock['image_id']) or not re.fullmatch(
            r'[a-z0-9][a-z0-9.:/_-]*@sha256:[a-f0-9]{64}', lock['image'], re.I):
        raise ValueError('Invalid toolchain image identity')
    if not all(safe_path(value) for value in lock.get('tools',{}).values()):
        raise ValueError('Invalid container tool path')
    return lock


LOCK = load_lock(Path(__file__).with_name('orfs-lock.json'))
ROOT = LOCK['root']
TOOLS = LOCK.get('tools', {})
ROUTE_REPORT = LOCK.get('reports',{}).get('route','5_2_route.json')
FINISH_REPORT = LOCK.get('reports',{}).get('finish','6_report.json')
OPENROAD = TOOLS.get('openroad', ROOT+'/tools/install/OpenROAD/bin/openroad')
YOSYS = TOOLS.get('yosys', ROOT+'/tools/install/yosys/bin/yosys')
KLAYOUT = TOOLS.get('klayout', 'klayout')
ENVIRONMENT = TOOLS.get('environment', ROOT+'/env.sh')
# Use the same commands for Make and direct invocation, even with a relocated install.
MAKE_ENV = 'source "'+ENVIRONMENT+'"; cd "$FLOW_HOME"; '
synth = LOCK.get('scripts',{}).get('scripts/synth.tcl','scripts/synth.tcl')
if not safe_path('/'+synth):
    raise ValueError('Invalid synthesis script')
MAKE_ENV += f'export CHIPGO_SYNTH_SCRIPT="$FLOW_HOME/{synth}"; '
for variable, tool in [('OPENROAD_EXE','openroad'),('YOSYS_EXE','yosys'),('KLAYOUT_CMD','klayout')]:
    if tool in TOOLS:
        MAKE_ENV += f'export {variable}="{TOOLS[tool]}"; '


def apply_assets(platform, technology):
    assets = LOCK.get('platformHashes',{}).get(platform)
    if assets is not None:
        # Never allow a profile to silently drop a required PDK asset.
        if set(assets) != set(technology['assetHashes']) or any(
                not re.fullmatch('[0-9a-f]{64}',value) for value in assets.values()):
            raise ValueError('Incomplete platform hashes for '+platform)
        technology['assetHashes'] = dict(assets)


def metric(data, key):
    return data.get(LOCK.get('metricKeys',{}).get(key,key))


def check_versions(versions):
    for tool, expected in LOCK.get('requires',{}).items():
        if tool in versions and not re.search(r'(?<![\w.])'+re.escape(expected)+r'(?![\w.])',versions[tool]):
            raise ValueError(f'{tool} requires {expected}, detected {versions[tool]}')


def checkpoint_names(contract):
    files = {file for spec in contract.values() for file in spec['files']}
    mapping = LOCK.get('checkpoints',{})
    for canonical,native in mapping.items():
        if (canonical not in files or native in files or not re.fullmatch(r'[A-Za-z0-9_][\w.-]*',native)
                or Path(canonical).suffix != Path(native).suffix):
            raise ValueError('Invalid checkpoint mapping: '+canonical)
    if len(set(mapping.values()))!=len(mapping):
        raise ValueError('Ambiguous checkpoint mapping')
    return mapping


def expose_checkpoints(directory, mapping):
    """Keep the native Make dependencies and publish stable names to consumers."""
    for canonical,native in mapping.items():
        source = directory/native
        target = directory/canonical
        if source.is_symlink() or target.is_symlink():
            raise ValueError('Linked checkpoint path: '+native)
        if not source.is_file():
            if target.exists():
                raise ValueError('Missing mapped checkpoint: '+native)
            continue
        if target.exists():
            # A restored checkpoint may already hold two independently verified copies.
            from tool_runtime import sha
            if not source.samefile(target) and sha(source)!=sha(target):
                raise ValueError('Conflicting checkpoint names: '+canonical)
        else:
            os.link(source,target)
