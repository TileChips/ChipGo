"""Reproduce the adapted project's RTL activity window with the selected power simulator."""
import json
import shutil
from workload_sim import run
from pathlib import Path
from tempfile import TemporaryDirectory

from window import export_window
from clock_activity import clock_activity


def main():
    folder = Path(__file__).resolve().parent
    root = folder.parents[1]
    config = json.loads((root/'orfs.json').read_text(encoding='utf-8'))
    workload = json.loads((folder/'workload.json').read_text(encoding='utf-8'))
    out = folder/'out'
    out.mkdir(exist_ok=True)
    (out/'activity.json').write_text(json.dumps({'status':'unverified'}))

    def resolve(name):
        file = (root/name.removeprefix('dir::')).resolve()
        if not file.is_relative_to(root):
            raise ValueError('Input outside project: '+name)
        return file

    with TemporaryDirectory(dir=out) as temp:
        work = Path(temp)
        for name, source in workload.get('data_files', {}).items():
            dest = (work/name).resolve()
            if not dest.is_relative_to(work):
                raise ValueError('Invalid stimulus path: '+name)
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(resolve(source), dest)
        scope = workload['scope'].replace('.', '/')
        period = float(config['CLOCK_PERIOD'])
        sources = [resolve(name) for name in config['VERILOG_FILES']]
        models = sorted(p for p in (folder/'models').glob('*') if p.suffix in ('.sv','.v'))
        includes = ['-I'+str(resolve(name)) for name in config.get('VERILOG_INCLUDE_DIRS', [])]
        simulator = run(work, out, 'rtl', scope, period, [*includes, *map(str,sources)],
                        list(map(str,models)), str(folder/'tb.sv'), workload, 1800)
        lines = (out/'simulation.log').read_text(errors='replace')
        if not any(row.split()[:1] == ['WORKLOAD_PASS'] for row in lines.splitlines()) or any(
                row.startswith(('WORKLOAD_FAIL','FATAL:','ERROR:')) for row in lines.splitlines()):
            raise ValueError('Power workload failed. See out/simulation.log')
        wave = work/'window.vcd'
        window = export_window(work/'power.vcd',wave,lines)
        activity = clock_activity(wave,scope,config['CLOCK_PORT'],period,window['vcd_tick_ns'])
        wave.replace(out/'power.vcd')
        (out/'activity.json').write_text(json.dumps(dict(status='passed',scope=scope,
            simulator=simulator,window=window,clock_activity=activity),indent=2))


if __name__ == '__main__':
    main()
