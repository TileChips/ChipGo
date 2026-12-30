"""Eligibility and traceability of measured, combinational drive changes."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from common import PLATFORM, TECHNOLOGY, save, sha
from physical_repair import DRIVER_FAMILIES, measured_repairs, valid_repair


class ElectricalRepairTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name)
        self.layout = self.work/'routed.def'
        self.report = self.work/'implementation/reports'/PLATFORM/'top/base/6_finish.rpt'
        self.report.parent.mkdir(parents=True)
        self.library = self.work/'stage-toolchain/platforms'/PLATFORM
        self.lib = self.library/TECHNOLOGY['files']['liberty']
        self.lef = self.library/TECHNOLOGY['files']['cellLef']

    def freeze(self, masters):
        # Minimal independent cell interfaces. Real pin names/functions are
        # always obtained from the locked runtime assets, not from this test.
        self.lib.parent.mkdir(parents=True, exist_ok=True)
        self.lef.parent.mkdir(parents=True, exist_ok=True)
        self.lef.write_text(''.join(f'MACRO {name}\n  CLASS CORE ;\nEND {name}\n' for name in masters))
        self.lib.write_text(''.join(f'cell ({name}) {{\n'
                                    '  pin (IN) { direction : input; }\n'
                                    '  pin (OUT) { direction : output; function : "!IN"; }\n}\n'
                                    for name in masters))
        self.lock_assets()

    def lock_assets(self):
        hashes = {TECHNOLOGY['files'][key]: sha(path)
                  for key, path in [('liberty', self.lib), ('cellLef', self.lef)]}
        context = patch.dict(TECHNOLOGY['assetHashes'], hashes)
        context.start()
        self.addCleanup(context.stop)

    def report_drivers(self, drivers, heading='max capacitance', pin='OUT'):
        self.layout.write_text(f'COMPONENTS {len(drivers)} ;\n'
                               + ''.join(f'- {inst} {cell} + PLACED ( 0 0 ) N ;\n' for inst, cell in drivers)
                               + 'END COMPONENTS\n')
        self.report.write_text(heading+'\n\n'
                               + ''.join(f'{inst}/{pin} 2.01 2.12 -0.11 (VIOLATED)\n' for inst, _ in drivers))
        kind = 'max_slew' if heading == 'max slew' else 'max_cap'
        self.verdict = {'electrical_checks': {kind: {'status': 'violations', 'count': len(drivers)}},
                        'artifacts': {'def': {'path': self.layout.name, 'sha256': sha(self.layout)}},
                        'physical_checks': {'electrical': {'evidence': {
                            self.report.relative_to(self.work).as_posix(): sha(self.report)}}}}

    def measure(self):
        return measured_repairs(self.work, self.verdict, 'top').get('ELECTRICAL_UPSIZE', [])

    def test_full_batches_and_disallowed_technology_families(self):
        self.assertTrue({'OAI22', 'OAI221', 'AOI21', 'AND2', 'OR4'} <= set(DRIVER_FAMILIES))
        self.assertEqual(len(DRIVER_FAMILIES), len(set(DRIVER_FAMILIES)))
        self.assertFalse(any(name.startswith(('CLK', 'DFF', 'SDFF', 'TBUF', 'DL', 'TLAT'))
                             for name in DRIVER_FAMILIES))
        self.freeze([f'{name}_X{size}' for name in DRIVER_FAMILIES for size in (1, 2, 4)])
        drivers = [(f'unit{n}_{size}', f'{name}_X{size}')
                   for n, name in enumerate(DRIVER_FAMILIES) for size in (1, 2)]
        self.report_drivers(drivers)
        batch = self.measure()
        self.assertTrue(valid_repair('ELECTRICAL_UPSIZE', batch))
        self.assertCountEqual([(row['instance'], row['from']) for row in batch], drivers)
        self.assertEqual(self.verdict['electrical_repair']['eligible_instances'], len(drivers))
        self.assertEqual(self.verdict['electrical_repair']['skipped'], {})

    def test_receiver_slew_never_upsizes_the_load(self):
        self.freeze(['BUF_X1', 'BUF_X2'])
        self.report_drivers([(f'load{n}', 'BUF_X1') for n in range(20)], 'max slew', 'IN')
        self.assertEqual(self.measure(), [])
        details = self.verdict['electrical_repair']
        self.assertEqual(details['reported_pins'], 20)
        self.assertEqual(details['skipped'], {'unverified_output_or_library': 20})
        self.assertIn('SLEW_MARGIN', details['guidance'])

    def test_partial_results_identify_exclusions_and_preserve_other_instances(self):
        self.freeze(['OAI22_X1', 'OAI22_X2', 'OAI22_X4'])
        save(self.work/'input/config.json', {'ADDITIONAL_DONT_USE_CELLS': ['OAI22_X4']})
        cells = ('OAI22_X1', 'OAI22_X2', 'OAI22_X4', 'DFF_X1', 'CLKBUF_X1', 'TBUF_X1')
        self.report_drivers([(f'unit{n}', cell) for n, cell in enumerate(cells)])
        self.assertEqual([r['to'] for r in self.measure()], ['OAI22_X2'])
        summary = self.verdict['electrical_repair']
        self.assertEqual(summary['reported_violations'], len(cells))
        self.assertEqual(summary['skipped'], {'excluded_target': 1, 'unsupported_or_maximum_drive': 3, 'unverified_output_or_library': 1})
        self.assertIn('CAP_MARGIN', summary['guidance'])

    def test_clock_buffers_follow_verified_library_steps(self):
        self.freeze(['CLKBUF_X1', 'CLKBUF_X2', 'CLKBUF_X3'])
        self.report_drivers([(f'leaf{n}', f'CLKBUF_X{n}') for n in (1, 2, 3)])
        values = self.measure()
        self.assertEqual([row['to'] for row in values], ['CLKBUF_X2', 'CLKBUF_X3'])
        self.assertTrue(valid_repair('ELECTRICAL_UPSIZE', values))
        self.assertFalse(valid_repair('ELECTRICAL_UPSIZE', [dict(values[1], to='CLKBUF_X4')]))

    def test_saturated_clock_leaf_requires_verified_output(self):
        self.freeze(['CLKBUF_X3'])
        for heading in ('max capacitance', 'max slew'):
            for pin in ('OUT', 'IN'):
                self.report_drivers([('leaf', 'CLKBUF_X3')], heading, pin)
                self.assertEqual(self.measure(), [])
                detail = self.verdict['electrical_repair']
                self.assertEqual(detail.get('overloaded_clock_buffers', 0), int(pin == 'OUT'))
                if pin == 'OUT':
                    self.assertIn('CTS_CLUSTER_SIZE', detail['guidance'])

    def test_modified_or_unproven_evidence_cannot_authorize_a_repair(self):
        self.freeze(['OAI221_X1', 'OAI221_X2'])
        self.report_drivers([(f'unit{n}', 'OAI221_X1') for n in range(2)])
        self.assertEqual(len(self.measure()), 2)
        with patch.dict(self.verdict['physical_checks']['electrical'], evidence=None):
            self.assertEqual(self.measure(), [])
            self.assertEqual(self.verdict['electrical_repair']['skipped'], {'unverified_evidence': 1})
        for path in (self.lib, self.lef, self.report):
            with self.subTest(asset=path.name):
                original = path.read_bytes()
                path.write_bytes(original+b'\n')
                self.assertEqual(self.measure(), [])
                self.assertEqual(self.verdict['electrical_repair']['eligible_instances'], 0)
                path.write_bytes(original)
        self.lib.write_text(self.lib.read_text().replace('"!IN"', '"IN"', 1))
        self.lock_assets()
        self.assertEqual(self.measure(), [])

    def test_omitted_target_and_normalized_name_collision(self):
        self.freeze(['NOR2_X1'])
        self.report_drivers([(f'unit[{n}]', 'NOR2_X1') for n in range(3)])
        self.assertEqual(self.measure(), [])
        self.freeze(['NOR2_X1', 'NOR2_X2'])
        variants = ('unit[0]', r'unit\[0\]')
        self.report_drivers([(v, 'NOR2_X1') for v in variants])
        self.assertEqual(self.measure(), [])
        self.assertEqual(self.verdict['electrical_repair']['skipped'], {'unmatched_instance': 1})
