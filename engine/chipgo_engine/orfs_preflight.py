"""Isolated OpenROAD checks on a staged checkpoint before publishing an attempt."""

from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from common import IMAGE, OPENROAD, PLATFORM, command, docker, save, sha
from orfs_flow import MAKE_ENV, config_text, freeze_stage_hooks, stage_asset_args
from repair_policy import CONTRACT


def probe_global_route(work, config, files, timeout, stage='cts'):
    """Validate future hooks statically. Only probe an already sealed pre-route DB."""
    hooks = (['POST_CTS_TCL'] if stage == 'placement' else []) + ['PRE_GLOBAL_ROUTE_TCL', 'POST_GLOBAL_ROUTE_TCL']
    selected = [key for key in hooks if config.get(key)]
    if config.get('ELECTRICAL_UPSIZE'):
        selected.append('ELECTRICAL_UPSIZE')
    if not selected:
        return
    if stage not in ('placement', 'cts'):
        raise ValueError('TCL_PREFLIGHT: unsupported checkpoint')
    base = Path('implementation/results') / PLATFORM / config['DESIGN_NAME'] / 'base'
    sealed = [base / name for name in CONTRACT['orfsCheckpoints'][stage]['files']]
    if any(path.as_posix() not in files for path in sealed):
        raise ValueError('TCL_PREFLIGHT: checkpoint requires a sealed database and constraints')
    # POST hooks depend on objects produced by the formal stage. Running
    # them on a predecessor DB causes false failures, and creating that DB
    # here would duplicate CTS/GRT. Record exactly which checks were made.
    dynamic = [key for key in selected if stage == 'cts' and key in ('PRE_GLOBAL_ROUTE_TCL', 'ELECTRICAL_UPSIZE')]
    receipt = dict(stage=stage, hooks=selected, image=IMAGE, probed=dynamic,
                   static_only=[key for key in selected if key not in dynamic],
                   inputs={path.name: files[path.as_posix()] for path in sealed})
    if not dynamic:
        # config_text validates project-relative frozen scripts and Tcl policy.
        config_text(config, work/'input')
        save(work/'tcl-preflight.json', receipt)
        return
    with TemporaryDirectory(prefix='probe-', dir=work) as tmp:
        folder = Path(tmp)
        script = config_text(config, work/'input', folder=folder)
        (folder/'config.mk').write_text(script, encoding='utf-8')
        freeze_stage_hooks(config, folder, False)
        (folder/'probe.tcl').write_text(
            'foreach k {RESULTS_DIR REPORTS_DIR LOG_DIR OBJECTS_DIR} {\n'
            '  if {[info exists ::env($k)]} {file mkdir $::env($k)}\n'
            '}\nforeach f [glob /sealed/*] {\n'
            '  file link -symbolic [file join $::env(RESULTS_DIR) [file tail $f]] $f\n'
            '}\nsource $::env(SCRIPTS_DIR)/load.tcl\n'
            'erase_non_stage_variables grt\n'
            'load_design 4_cts.odb 4_cts.sdc\n'
            'proc global_route_helper {} {source_step_tcl PRE GLOBAL_ROUTE}\n'
            'global_route_helper\nputs CHIPGO_HOOK_OK\n', encoding='utf-8')
        (folder/'probe.mk').write_text(
            f'chipgo-preflight:\n\t@{OPENROAD} -no_init -threads $(NUM_CORES) -exit /probe/probe.tcl\n',
            encoding='utf-8')
        args = docker(work, 'chipgo-tcl-'+uuid4().hex, scratch=True)[:-1]
        args += ['-v', f'{folder}:/probe:ro', '-v', f'{work/"input"}:/input:ro']
        args += stage_asset_args(config)
        for path in sealed:
            args += ['-v', f'{work/path}:/sealed/{path.name}:ro']
        script = ('set -e; mkdir /work/implementation; cp /probe/*.tcl /work/implementation/; ' + MAKE_ENV +
                  'exec make -s -j1 -f Makefile -f /probe/probe.mk DESIGN_CONFIG=/probe/config.mk '
                  'WORK_HOME=/work/implementation NUM_CORES="$EDA_BUILD_JOBS" chipgo-preflight')
        log = work/'tcl-preflight.log'
        result = command(args+['--entrypoint', 'bash', IMAGE, '-c', script], log, min(timeout, 180))
        with log.open('rb') as stream:
            stream.seek(max(0, log.stat().st_size-8192))
            tail = stream.read().decode('utf-8', errors='replace')
        if result['returncode'] or 'CHIPGO_HOOK_OK' not in tail.splitlines():
            detail = '\n'.join(line for line in tail.splitlines() if not line.startswith('EDA_CGROUP_EVIDENCE='))
            raise ValueError('TCL_PREFLIGHT: '+', '.join(dynamic)+' failed before attempt admission. '+detail[-1800:])
        save(work/'tcl-preflight.json', dict(receipt, log_sha256=sha(log)))
