"""Resolve FreePDK45 SRAM hierarchy mismatches with a full transistor comparison."""
import json
from pathlib import Path
import re
import sys

from common import HERE, TECHNOLOGY, read, save, sha
from orfs_flow import macro_view_paths


SRAM_LVS_SCRIPTS = ('lvs_sram.py', 'lvs/normalize_chip_sram.py',
                    'lvs/sram_comparison.rb', 'lvs/sram_topology.py')


def merge_macro_libraries(paths, destination):
    """Coalesce byte-identical shared subcircuits only. Keep the frozen inputs intact."""
    block = re.compile(rb'(?ims)^\.subckt[ \t]+(\S+)[^\n]*\n.*?^\.ends\b[^\n]*(?:\n|$)')
    definitions = {}
    def unique(match):
        name = match[1].upper()
        if name not in definitions:
            definitions[name] = match[0]
            return match[0]
        if definitions[name] != match[0]:
            raise ValueError(f'Conflicting macro CDL definition: {name!r}')
        return b''
    with destination.open('wb') as output:
        for path in paths:
            output.write(block.sub(unique, path.read_bytes()) + b'\n')


def matching_sram_views(config, inputs, comparison):
    if not TECHNOLOGY['capabilities']['sramComparison'] or comparison['passed'] or comparison.get('extraction_issues'):
        return None
    # The default comparison must have reached the macro and its hierarchy.
    # Missing masters and extraction failures keep their original diagnosis.
    failed = {row['layout'] for row in comparison['failed_circuits']
              if row['status'] in ('NoMatch', 'Skipped') and row['layout'] and row['reference']
              and row['layout'].upper() == row['reference'].upper()}
    if not failed:
        return None
    declared = []
    for role, suffix in (('ADDITIONAL_GDS', '.gds'), ('ADDITIONAL_CDL', '.cdl')):
        by_name = {}
        for value in macro_view_paths(config, inputs, role, suffix):
            path = inputs/Path(value).relative_to('/input')
            if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', path.stem):
                by_name.setdefault(path.stem, []).append(path)
        declared.append(by_name)
    layouts, references = declared
    matches = (failed | set(comparison.get('matched_circuits', []))) & layouts.keys() & references.keys()
    if not failed.intersection(matches) or len({name.upper() for name in matches}) != len(matches):
        return None
    if any(len(layouts[name]) != 1 or len(references[name]) != 1 for name in matches):
        return None
    views = [(name, layouts[name][0], references[name][0]) for name in sorted(matches)]
    return views[0] if len(views) == 1 else views


def compare_sram_hierarchy(out, checks, klayout, deck, top, gds, cdl, views, *, work=None):
    views = views if isinstance(views, list) else [views]
    def mapped(value):
        if not isinstance(value, Path) or klayout[:2] != ['docker','run']:
            return str(value)
        if value.is_relative_to(HERE):
            return '/eda/'+value.relative_to(HERE).as_posix()
        return '/work/'+value.relative_to(work).as_posix()

    sources = dict(gds=gds, reference=cdl)
    masters = {}
    for name, layout, reference in views:
        if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name) or name in masters or name.upper()==top.upper():
            raise ValueError('Invalid SRAM master')
        masters[name] = dict(gds=mapped(Path(layout)), cdl=mapped(Path(reference)))
        sources[name+'.gds'], sources[name+'.cdl'] = layout, reference
    source_hashes = {key: sha(path) for key, path in sources.items()}
    catalogue = out/'sram-masters.json'
    catalogue.write_text(json.dumps(masters), encoding='utf-8')
    library = out/'sram-library.cdl'
    merge_macro_libraries([ref for _, _, ref in views], library)
    norm_gds, norm_cdl = out/'normalized-layout.gds', out/'normalized-reference.cdl'
    flat_macro = out/'normalized-macro.cdl'
    proof = out/'lvs-sram-normalization.json'

    def run(stage, script, log, reports, timeout, **values):
        args = [arg for key, value in values.items() for arg in ('-rd', f'{key}={mapped(value)}')]
        checks.run(stage, klayout + ['-r', mapped(script), *args], log, reports, timeout,
                   cache_inputs=source_hashes)

    run('lvs_sram_prepare', HERE/'lvs/normalize_chip_sram.py', out/'lvs-sram-normalize.log',
        (norm_gds, norm_cdl, flat_macro, proof), 900,
        chip_top=top, catalogue=catalogue, chip_gds=gds, chip_cdl=cdl,
        macro_cdl=library, normalized_gds=norm_gds,
        normalized_cdl=norm_cdl, flat_macro_cdl=flat_macro, receipt=proof)
    rules, separator, tail = Path(deck).read_text(encoding='utf-8').rpartition('\ncompare\n')
    if not separator or tail.strip():
        raise ValueError('Unexpected locked LVS deck structure')
    topologies = {name: out/f'topology-{name}.json' for name in masters}
    combined = out/'compare-chip-sram.lvs'
    seed = (HERE/'lvs/sram_comparison.rb').read_text(encoding='utf-8')
    combined.write_text(rules+'\n'+seed+'\ncompare\n', encoding='utf-8')
    report, receipt = out/'layout-sram.lvsdb', out/'lvs-sram.json'
    run('lvs_sram_compare', combined, out/'klayout-lvs-sram.log', (report, *topologies.values()), 5400,
        input=norm_gds, schematic=norm_cdl, lvs_report=report, work=out, sram_masters=','.join(masters),
        python='/usr/bin/python3' if klayout[:2]==['docker','run'] else sys.executable, matcher=HERE/'lvs/sram_topology.py')
    run('lvs_sram_report', HERE/'lvs/read_report.py', out/'lvs-sram-report.log', (receipt,), 120,
        expected_top=top, lvs_report=report, receipt=receipt)
    if source_hashes != {key: sha(path) for key, path in sources.items()}:
        raise ValueError('Source GDS or CDL changed during SRAM LVS')
    result = read(receipt)
    if result['passed'] and not masters.keys() <= set(result['matched_circuits']):
        raise ValueError('Final comparison did not match every checked SRAM')
    macro_records = {name: dict(sram_master=name, macro_gds_sha256=source_hashes[name+'.gds'],
        macro_cdl_sha256=source_hashes[name+'.cdl'], sram_topology=read(path))
        for name, path in topologies.items()}
    legacy = next(iter(macro_records.values())) if len(macro_records) == 1 else {}
    # The signoff manifest and SSH artifact collector both retain this file.
    save(out/'topology.json', legacy.get('sram_topology', {'masters': macro_records}))
    return receipt, report, dict(method='sram_transistor_topology', sram_masters=macro_records, **legacy,
        comparison_deck_sha256=sha(combined), comparison_gds_sha256=sha(norm_gds),
        comparison_reference_sha256=sha(norm_cdl), normalization=read(proof))
