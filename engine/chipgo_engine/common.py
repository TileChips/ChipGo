"""Pinned ORFS runtime and Docker policy. Registered tools use tool_runtime directly."""
import json
import os
import re
from functools import partial
from pathlib import PurePosixPath, Path

from toolchain import LOCK, OPENROAD, apply_assets
from resources import docker_resources
from container_watch import wrap_docker
from tool_runtime import (
    HERE as HERE, command as run_command, copy_verified as copy_verified,
    manifest_path as manifest_path, publish_path as publish_path, read as read,
    save as save, sha as sha,
)

from controller_runtime import (ACTION_PROVENANCE as ACTION_PROVENANCE, ROOT as ROOT, RUNTIME as RUNTIME,
                                capture_stage_commands as capture_stage_commands, observation as observation)


def load_platforms(root):
    index = json.loads((root/'platforms/index.json').read_text(encoding='utf-8'))
    platforms = {}
    profiles = set()
    for name in index['ids']:
        if not re.fullmatch('[a-z][a-z0-9_]*', name) or name in platforms:
            raise ValueError('Invalid or duplicate platform identifier')
        folder = root/'platforms'/name
        spec = json.loads((folder/'platform.json').read_text(encoding='utf-8'))
        lock = json.loads((folder/'lock.json').read_text(encoding='utf-8'))
        if (not spec['profile'] or spec['profile'] in profiles or spec.keys() & lock.keys()
                or spec['files']['liberty'] not in lock['assetHashes']):
            raise ValueError('Invalid or duplicate platform profile: ' + name)
        capabilities = spec.get('capabilities')
        if (not isinstance(capabilities, dict) or type(capabilities.get('nativeLvs')) is not bool
                or capabilities.get('antennaRepairMode') not in ('buffer_isolation', 'diode')):
            raise ValueError('Invalid platform capabilities: ' + name)
        profiles.add(spec['profile'])
        platforms[name] = dict(**spec, **lock, default=name == index['default'])
    if index['default'] not in platforms:
        raise ValueError('Invalid default platform')
    return platforms, index['default']


ORFS_PLATFORMS, DEFAULT_PDK = load_platforms(HERE)
DEFAULT_ORFS_PROFILE = ORFS_PLATFORMS[DEFAULT_PDK]['profile']
ORFS_PROFILES = {value['profile']:key for key,value in ORFS_PLATFORMS.items()}
ORFS_PROFILE = os.environ.get('CHIPGO_ORFS_PROFILE', DEFAULT_ORFS_PROFILE)
if ORFS_PROFILE not in ORFS_PROFILES:
    raise ValueError('Unknown built-in ORFS profile: '+ORFS_PROFILE)
PLATFORM = ORFS_PROFILES[ORFS_PROFILE]
TECHNOLOGY = ORFS_PLATFORMS[PLATFORM]
apply_assets(PLATFORM, TECHNOLOGY)
LIBRARY = TECHNOLOGY['library']
STREAM_TECH_NAME = f'chipgo-{PLATFORM}.lyt'

# Preserve the exact pin records of frozen attempts while keeping one source of
# truth for each process. Exclusions affect old receipts only, never image checks.
def platform_pins(platform, technology):
    receipt = technology['receipt']
    files = technology['files']
    pins = dict(platform=platform, library=technology['library'], corner=technology['corner'],
                liberty=files['liberty'], drc_deck=files['drc'])
    if receipt['includeFilePins']:
        pins.update(drc_description=technology['drcDescription'], library_cdl=files['cdl'],
                    tech_lef=files['techLef'], cell_lef=files['cellLef'], gds=files['gds'],
                    klayout_tech=files['streamTech'], klayout_layers=files['layers'],
                    routing_layers=technology['routingLayers'], rcx_rules=files['rcx'])
    if receipt['profileHashes']:
        pins.update(lvs_deck=technology['lvs']['deck'],
                    sha256={k:v for k,v in technology['assetHashes'].items() if k not in receipt['excludeHashes']})
    if receipt['registryPins']:
        pins['signoffBundle'] = technology['signoffBundle']['sha256']
    return pins


PINS = {k:v for k,v in LOCK.items() if k != 'build'}
PINS.update(platform_pins(PLATFORM, TECHNOLOGY))
ORFS_LOCK_FILES = ('orfs-lock.json', 'platforms/index.json', f'platforms/{PLATFORM}/platform.json',
                   f'platforms/{PLATFORM}/lock.json', *('platforms/'+file for file in TECHNOLOGY['implementationAssets']))
IMAGE = PINS['image']


def local_image_id(pin, deployed=Path('/usr/local/lib/chipgo/docker-image-ids.json')):
    # An SSH deployment can use Docker's config ID for the pinned OCI manifest.
    ids = read(deployed) if deployed.is_file() else {}
    local = ids.get(pin, pin)
    if local != pin:
        aliases = read(HERE/'docker-identities.json').get(pin, {})
        if PINS['architecture'] != 'linux/amd64' or local not in aliases.values():
            raise ValueError(f'Unrecognized Docker image ID for {pin}')
    return local


LOCAL_IMAGE = local_image_id(PINS['image_id'])
ORFS_ROOT = PINS['root']
PLATFORM_DIR = (PurePosixPath if os.name=='nt' else Path)(ORFS_ROOT)/'flow/platforms'/PLATFORM
PDK = PLATFORM_DIR


def prepare_docker_command(argv):
    argv=list(map(str,argv))
    # docker load restores the immutable image ID even when the registry
    # association is absent. Keep the registry reference in run evidence.
    image = IMAGE
    if argv[:2] == ['docker', 'run'] and '--entrypoint' in argv:
        entrypoint = argv.index('--entrypoint') + 1
        image_index = entrypoint + 1
        if image_index < len(argv) and argv[image_index] in (IMAGE, PINS['image_id']):
            if (os.environ.get('CHIPGO_SSH_PARALLEL') == '1' and argv[image_index] == IMAGE
                    and (argv[entrypoint] == OPENROAD or Path(argv[entrypoint]).name == 'openroad') and '--cpus' in argv[:entrypoint]
                    and '/layout-export.py' not in argv[image_index+1:]):
                threads = argv[argv.index('--cpus')+1]
                if '-threads' in argv[image_index+1:]:
                    argv[argv.index('-threads',image_index+1)+1] = threads
                else:
                    argv[image_index+1:image_index+1] = ['-threads',threads]
            image = argv[image_index] = LOCAL_IMAGE
            platform_set = any(opt == '--platform' or opt.startswith('--platform=')
                               for opt in argv[2:entrypoint-1])
            argv.insert(2,'--pull=never')
            if not platform_set:
                argv.insert(3,'--platform='+PINS['architecture'])
    if argv[:2] == ['docker','run']:
        user = os.environ.get('CHIPGO_DOCKER_USER')
        if user and '--user' not in argv:
            argv[2:2] = ['--user',user,'-e','HOME=/tmp']
    return wrap_docker(argv,image)


command = partial(run_command, prepare=prepare_docker_command)


def docker(job, name=None, *, policy=None, scratch=False):
    args = ['docker', 'run', '--rm', '--platform', PINS['architecture'], '--network', 'none',
            *docker_resources(policy), '--cap-drop=ALL', '--security-opt', 'no-new-privileges',
            '--pids-limit', '512', '-e', 'QT_QPA_PLATFORM=offscreen']
    if name:
        args += ['--name', name]
    for script in ('klayout_stream_check.py','render_layout.py','layout_check.py'):
        args += ['-v',f'{HERE/script}:/repo/desktop/eda/{script}:ro']
    if scratch:
        args += ['--read-only', '--tmpfs', '/tmp:rw,size=256m', '--tmpfs', '/work:rw,size=4g,mode=1777',
                 '-e', 'HOME=/tmp']
    else:
        args += ['-v', f'{job}:/work']
    return args + ['-w', '/work', '--entrypoint']
