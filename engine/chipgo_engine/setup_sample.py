"""Run installation qualification with an external, admitted project."""
import argparse
import json
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input-dir', type=Path, required=True,
                        help='Admitted project with config.json and verification inputs')
    parser.add_argument('--output', type=Path, required=True,
                        help='New directory for this run and its independent acceptance evidence')
    args = parser.parse_args()
    sample = args.input_dir.resolve()
    if not (sample / 'config.json').is_file():
        parser.error('Use an admitted project directory containing config.json')
    if args.output.exists() or args.output.resolve().is_relative_to(sample):
        parser.error('Choose a new output directory outside the input project')
    from engine import Engine, PHYSICAL_STAGES

    engine = Engine(args.output, 'chipgo-setup-sample', 'setup-sample',
                    max_attempts=1, input_dir=sample)
    for stage in PHYSICAL_STAGES:
        if engine.stage(stage).get('passed') is not True:
            return 1
    verdict = engine.audit()
    print(json.dumps({
        'passed': verdict.get('passed') is True,
        'resultStatus': verdict.get('result_status'),
        'verdict': (engine.work / 'verdict.json').relative_to(engine.job).as_posix(),
    }))
    return 0 if verdict.get('passed') is True else 1


if __name__ == '__main__':
    raise SystemExit(main())
