"""Read-only probe of the pinned implementation and physical verification tools."""
import argparse
import json
import re
import shlex
import subprocess
from common import LOCAL_IMAGE, LOCAL_SIMULATION_IMAGE, local_image_id, PLATFORM, PLATFORM_DIR, PINS, TECHNOLOGY
from klayout_runtime import command as klayout_command
from lvs_check import check_deck
from stage_artifacts import upstream_files
from orfs_flow import inspect_image, verify_assets, STAGE_TARGETS
from toolchain import OPENROAD, YOSYS, KLAYOUT, MAKE_ENV, check_versions


def probe_simulators(image):
    probe = """set -e
verilator --version
iverilog -V > /tmp/iverilog.version 2>&1
vvp -V > /tmp/vvp.version 2>&1
head -n 1 /tmp/iverilog.version
head -n 1 /tmp/vvp.version
echo 'module tb; initial #1 $finish; endmodule' > /tmp/tb.sv
verilator --lint-only --timing /tmp/tb.sv
iverilog -g2012 -o /tmp/tb /tmp/tb.sv
vvp /tmp/tb
"""
    result = subprocess.run(['docker','run','--rm','--pull=never','--network','none',
                             '--platform',PINS['architecture'],'--entrypoint','sh',local_image_id(image),'-c',probe],
                            capture_output=True,text=True,timeout=30)
    if result.returncode:
        raise RuntimeError('Simulator self-test failed: ' + (result.stderr or result.stdout)[-1000:])
    versions = {}
    for key, prefix, minimum in [('verilator', 'Verilator', 5), ('iverilog', 'Icarus Verilog version', 11),
                                 ('vvp', 'Icarus Verilog runtime version', 11)]:
        match = re.search('^' + prefix + r' (\d+\.\d+)\b', result.stdout, re.M)
        if not match or int(match[1].split('.')[0]) < minimum:
            raise RuntimeError(f'Expected {key} {minimum} or later')
        versions[key] = match[1]
    if versions['iverilog'] != versions['vvp']:
        raise RuntimeError('Icarus compiler and runtime versions differ')
    check_versions(versions)
    return versions


def probe_tools():
    identity = inspect_image()
    # Run the tool and process-library checks in one pristine pinned container.
    hashes = shlex.join(['sha256sum', *TECHNOLOGY['assetHashes']])
    probe = 'set -e; '+MAKE_ENV+f"""
test -f Makefile
command -v make python3 >/dev/null
yosys_version=$("{YOSYS}" -V)
openroad_version=$("{OPENROAD}" -version)
klayout_version=$("{KLAYOUT}" -v)
echo "CHIPGO_YOSYS=$yosys_version"
echo "CHIPGO_OPENROAD=$openroad_version"
echo "CHIPGO_KLAYOUT=$klayout_version"
while [[ "$1" != -- ]]; do
  goal=$1
  shift
  awk -F: -v goal="$goal" '$1 ~ /^[^[:space:]#]/ {{n=split($1,a," "); for(i=1;i<=n;i++) if(a[i]==goal) found=1}} END {{exit !found}}' Makefile ||
    {{ echo "Missing Make target $goal" >&2; exit 1; }}
done
shift
for file in "$@"; do
  test -s "$file" || {{ echo "Missing ORFS input $file" >&2; exit 1; }}
done
cat >/tmp/check.tcl <<'TCL'
foreach cmd {{read_db write_db read_sdc report_checks}} {{
  if {{![llength [info commands $cmd]]}} {{error "Missing Tcl command $cmd"}}
}}
TCL
"{OPENROAD}" -no_init -no_splash -exit /tmp/check.tcl
echo 'import odb, openroad' >/tmp/check.py
"{OPENROAD}" -no_init -no_splash -python -exit /tmp/check.py
cd {shlex.quote(str(PLATFORM_DIR))}
echo CHIPGO_ASSETS
{hashes}
"""
    result = subprocess.run(['docker','run','--rm','--pull=never','--platform',PINS['architecture'],
                             '--network','none','--entrypoint','bash',LOCAL_IMAGE,'-c',probe,'probe',
                             *STAGE_TARGETS.values(),'--',*sorted(upstream_files())], capture_output=True,text=True,timeout=60)
    if result.returncode:
        raise RuntimeError('ORFS capability probe failed: '+(result.stderr or result.stdout)[-1200:])
    output, _, assets = result.stdout.rpartition('CHIPGO_ASSETS\n')
    verify_assets(assets)
    versions = {}
    for key in ('yosys','openroad','klayout'):
        match = re.search('^CHIPGO_'+key.upper()+r'=([^\n]+)', output, re.M)
        if not match or not match[1].strip():
            raise RuntimeError('Missing tool version: '+key)
        versions[key] = match[1].strip()
    check_versions(versions)
    return identity, versions


if __name__ == '__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--managed-setup',action='store_true')
    args=parser.parse_args()
    native_lvs=None
    simulation_image_id=None
    simulators=None
    try:
        deck_sha256=check_deck()
        image, versions = probe_tools()
        if args.managed_setup:
            if TECHNOLOGY['lvs']['runtime']=='bundle':
                native_lvs=subprocess.run(klayout_command()+['-v'],capture_output=True,text=True,check=True,timeout=30).stdout.strip()
            simulation=subprocess.run(['docker','image','inspect',LOCAL_SIMULATION_IMAGE,
                                       '--format','{{.Id}} {{.Os}}/{{.Architecture}}'],
                                      capture_output=True,text=True,check=True,timeout=30).stdout.split()
            if simulation != [LOCAL_SIMULATION_IMAGE,PINS['architecture']]:
                raise RuntimeError('Simulator image differs from the selected lock')
            simulation_image_id=PINS['simulation_image_id']
            simulators=probe_simulators(simulation_image_id)
    except (OSError,ValueError,RuntimeError,subprocess.SubprocessError) as error:
        print(json.dumps(dict(passed=False,platform=PLATFORM,error=str(error))))
        raise SystemExit(1)
    print(json.dumps(dict(passed=True,image_id=image,platform=PLATFORM,lvs_deck_sha256=deck_sha256,
                          native_lvs=native_lvs,simulation_image_id=simulation_image_id,simulators=simulators,
                          versions=versions,output='\n'.join(versions.values()),error=''),ensure_ascii=False))
