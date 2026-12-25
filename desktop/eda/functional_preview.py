"""Run a staged spec test or replay a completed synthesis, with cancellation."""
import argparse
import os
import signal
from pathlib import Path
from functional import verify
from common import read


def completed_synthesis(attempt):
    from orfs_flow import output_path, verified_inputs
    attempt=Path(attempt).resolve()
    frozen=attempt/'input'
    if read(attempt/'synthesis-execution.json').get('returncode')!=0:
        raise ValueError('Replay needs completed ORFS synthesis')
    verified_inputs(attempt)
    config=read(frozen/'config.json')
    mapped=(output_path(attempt,config,'results')/'1_2_yosys.v').resolve()
    if not mapped.is_relative_to(attempt) or not mapped.is_file():
        raise ValueError('Mapped synthesis view missing or outside the attempt')
    return frozen,mapped


if __name__=='__main__':
    p=argparse.ArgumentParser();inputs=p.add_mutually_exclusive_group(required=True)
    inputs.add_argument('--input');inputs.add_argument('--mapped-attempt')
    p.add_argument('--mapped-simulator',choices=('iverilog','verilator'),default='iverilog')
    p.add_argument('--output',required=True)
    p.add_argument('--timeout',type=int,default=7200);p.add_argument('--cancel-file',required=True)
    a=p.parse_args();os.environ['EDA_CANCEL_FILE']=a.cancel_file
    def cancel(*_):Path(a.cancel_file).write_text('cancel')
    signal.signal(signal.SIGTERM,cancel);signal.signal(signal.SIGINT,cancel)
    frozen, mapped = completed_synthesis(a.mapped_attempt) if a.mapped_attempt else (a.input, None)
    models=None
    if mapped and a.mapped_simulator=='iverilog':
        from tempfile import TemporaryDirectory
        from orfs_flow import gate_models
        with TemporaryDirectory(prefix='orfs-simulation-models-') as root:
            folder=Path(root)
            models=gate_models(folder,folder)
            v=verify(frozen,a.output,netlist=mapped,cell_models=models,execution_timeout=a.timeout)
    else:
        v=verify(frozen,a.output,netlist=mapped,execution_timeout=a.timeout,mapped_simulator=a.mapped_simulator)
    raise SystemExit(0 if v['passed'] else 1)
