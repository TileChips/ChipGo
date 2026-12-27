"""Run the locked FreePDK45 extraction and LVS comparison on one flat SRAM inside the EDA image."""

import argparse
from pathlib import Path
import re
import subprocess
import sys

LVS = Path(__file__).resolve().parent
sys.path.insert(0, str(LVS.parent))
from common import TECHNOLOGY, read, save, sha
from toolchain import KLAYOUT
from lvs_check import check_deck


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('top', help='Macro name in the flat GDS and source CDL')
    parser.add_argument('gds', type=Path)
    parser.add_argument('cdl', type=Path)
    parser.add_argument('output', type=Path, help='New directory for LVS evidence')
    parser.add_argument('--normalize', action='store_true', help='Flatten the layout and CDL independently')
    args = parser.parse_args()
    if not re.fullmatch(r'[A-Za-z_][A-Za-z_0-9]*', args.top):
        parser.error('Unsupported macro name')
    if not TECHNOLOGY['capabilities']['sramComparison'] or not all(p.is_file() for p in (args.gds, args.cdl)):
        parser.error('The pinned FreePDK45 deck and both input files are required')

    output = args.output.resolve()
    source_gds, source_cdl = args.gds.resolve(), args.cdl.resolve()
    locked_deck = LVS.parent / TECHNOLOGY['lvs']['deck']
    locked_sha = check_deck()
    source = locked_deck.read_text(encoding='utf-8')
    rules, separator, tail = source.rpartition('\ncompare\n')
    if not separator or tail.strip():
        raise ValueError('Unexpected locked LVS deck structure')

    output.mkdir()
    source_digests = (sha(source_gds), sha(source_cdl))
    klayout = [KLAYOUT, '-b']
    if args.normalize:
        gds, cdl = output / f'{args.top}.gds', output / f'{args.top}.cdl'
        normalize = {'top': args.top, 'source_gds': source_gds, 'source_cdl': source_cdl,
                     'target_gds': gds, 'target_cdl': cdl}
        run_klayout(klayout, LVS / 'normalize_sram.py', normalize, output / 'normalize.log', 600)
    else:
        gds, cdl = source_gds, source_cdl
    seed_script = LVS / 'sram_comparison.rb'
    combined_deck = output / 'compare-sram.lvs'
    combined_deck.write_text(rules + '\n' + seed_script.read_text(encoding='utf-8') + '\ncompare\n', encoding='utf-8')
    native_report = output / 'macro.lvsdb'
    receipt = output / 'lvs.json'
    inputs = {'input': gds, 'schematic': cdl, 'lvs_report': native_report, 'work': output,
              'expected_top': args.top, 'python': sys.executable, 'matcher': LVS / 'sram_topology.py'}
    before = (sha(gds), sha(cdl))
    run_klayout(klayout, combined_deck, inputs, output / 'klayout.log', 600)
    run_klayout(klayout, LVS / 'read_report.py', {'expected_top': args.top, 'lvs_report': native_report,
                                                'receipt': receipt}, output / 'read-report.log', 120)

    if source_digests != (sha(source_gds), sha(source_cdl)) or before != (sha(gds), sha(cdl)):
        raise ValueError('Inputs changed during SRAM verification')
    result = read(receipt)
    result.update(scope='standalone-sram', gds_sha256=before[0], reference_sha256=before[1],
                  source_gds_sha256=source_digests[0], source_reference_sha256=source_digests[1],
                  locked_deck_sha256=locked_sha, comparison_deck_sha256=sha(combined_deck),
                  report_sha256=sha(native_report), topology=read(output / 'topology.json'))
    save(receipt, result)
    print(f'{args.top}: LVS {"PASS" if result["passed"] else "FAIL"} ({receipt})')
    return 0 if result['passed'] else 1


def run_klayout(klayout, script, variables, log, timeout):
    arguments = [arg for key, value in variables.items() for arg in ('-rd', f'{key}={value}')]
    try:
        with log.open('w', encoding='utf-8') as stream:
            subprocess.run(klayout + ['-r', str(script), *arguments], check=True, timeout=timeout,
                           stdout=stream, stderr=subprocess.STDOUT)
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        raise SystemExit(f'{script.name} failed: {log}') from error


if __name__ == '__main__':
    sys.exit(main())
