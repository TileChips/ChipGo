"""Run the packaged installation sample without contacting a model provider."""
import argparse
import json
from pathlib import Path

from common import HERE
from engine import Engine, PHYSICAL_STAGES


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True,
                        help='New directory for this run and its independent acceptance evidence')
    args = parser.parse_args()
    sample = HERE / 'setup-sample'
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
