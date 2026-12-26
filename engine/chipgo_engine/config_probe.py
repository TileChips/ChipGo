"""Check the configuration schema of the selected built-in ORFS platform."""
import json
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from toolchain import MAKE_ENV
from common import HERE, IMAGE, LIBRARY, ORFS_ROOT, PLATFORM, command, docker
from orfs_flow import NATIVE_FILES, INPUT_FIELDS, PARAMETERS, NUMERIC_RANGES, check_image, config_text


def classify_memories(lines):
    limit = int(lines[0])
    memories = []
    for line in lines[1:]:
        name, depth, width = line.rsplit('\t', 2)
        depth, width = int(depth), int(width)
        if not name or min(depth, width) < 1:
            raise ValueError('Invalid elaborated memory dimensions')
        memories.append(dict(instance=name, depth=depth, width=width, bits=depth*width))
    largest = max(memories, key=lambda row: row['bits'], default=None)
    required = largest['bits'] if largest else 0
    result = dict(status='exceeds_limit' if required > limit else 'within_limit', image=IMAGE,
                  count=len(memories), largest=largest, required_bits=required, configured_limit_bits=limit)
    if limit < required <= NUMERIC_RANGES['SYNTH_MEMORY_MAX_BITS'][1]:
        result['suggested_changes'] = {'SYNTH_MEMORY_MAX_BITS': required}
    return result


def memory_preflight(config, root, make_config):
    """Only a complete measurement from the pinned frontend can block admission."""
    try:
        check_image()
        with TemporaryDirectory(prefix='chipgo-memory-') as temp:
            job=Path(temp)
            (job/'config.mk').write_text(make_config,encoding='utf-8')
            argv=docker(job)[:-1]+['-v',f'{root}:/input:ro','-v',f'{HERE/"memory_preflight.tcl"}:/chipgo/check.tcl:ro']
            if (root/'hex').is_dir():
                argv+=['-v',f'{root/"hex"}:{ORFS_ROOT}/flow/hex:ro']
            target=f'/work/results/{PLATFORM}/'+config['DESIGN_NAME']+'/base/'+NATIVE_FILES.get('1_2_yosys.v','1_2_yosys.v')
            script=('set -e; '+MAKE_ENV+
                    'exec make -j1 DESIGN_CONFIG=/work/config.mk WORK_HOME=/work NUM_CORES="$EDA_BUILD_JOBS" '
                    'SYNTH_SCRIPT=/chipgo/check.tcl "$1"')
            result=command(argv+['--entrypoint','bash',IMAGE,'-c',script,'memory-preflight',target],job/'check.log',120)
            if result['returncode'] or not (job/'memories.complete').is_file():
                return dict(status='unverified',reason='frontend_measurement_unavailable',returncode=result['returncode'],
                            detail=(job/'check.log').read_text(errors='replace')[-900:])
            return classify_memories((job/'memories.complete').read_text().splitlines())
    except (OSError,ValueError,RuntimeError,IndexError,subprocess.TimeoutExpired) as error:
        return dict(status='unverified',reason=str(error)[:300])

if __name__ == '__main__':
    target=Path(sys.argv[1]).resolve()
    config=json.loads(target.read_text(encoding='utf-8'))
    config.setdefault('PDK',PLATFORM)
    config.setdefault('STD_CELL_LIBRARY',LIBRARY)
    fields=sorted(INPUT_FIELDS|PARAMETERS)
    try:
        make_config=config_text(config,target.parent,require_sdc=False)
        result=dict(checked=True,compatible=True,supported_fields=fields,
                    generates_default_sdc=not (config.get('PNR_SDC_FILE') or config.get('SIGNOFF_SDC_FILE')))
        if '--memory' in sys.argv[2:]:
            result['memory']=memory_preflight(config,target.parent,make_config)
            if result['memory']['status']=='exceeds_limit':
                result.update(compatible=False,failure_category='synthesis_memory_limit')
    except (ValueError,TypeError,KeyError,OSError) as error:
        result=dict(checked=True,compatible=False,error=str(error),supported_fields=fields,
                    unknown_fields=sorted(set(config)-set(fields)))
    print('EDA_CONFIG_JSON='+json.dumps(result))
