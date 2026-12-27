"""Synthetic regression cases for EDA adapters and independent evidence."""

import json
import os
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from adapter_reports import diagnose, drc_coverage, routed_geometry
from common import save, sha
from legacy_signoff import findings
from script_adapter import ScriptFlow
from spice_inputs import validate_reference
from task_cost import effective_budget


class AdapterEvidenceTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.flow = ScriptFlow(
            {'digest': 'fixture', 'adapters': {}, 'technology': {'files': {}}, 'stages': {}}
        )

    def test_adapter_report_requires_both_measurement_and_matching_report(self):
        from adapter_verification import validate_measurement
        report = self.root / 'setup.rpt'
        report.write_text('fixture')
        measurement = dict(report=report.name, sha256=sha(report), passed=True, slackNs={'slow': 1})
        check = lambda: validate_measurement('setup', measurement, self.root, self.root, ['slow'])
        self.assertTrue(check()['accepted'])
        report.write_text('replaced')
        self.assertIsNone(check()['accepted'])
        measurement['sha256'] = sha(report)
        measurement['slackNs'] = {}
        self.assertIsNone(check()['accepted'])

    def test_concurrent_admissions_share_probe_and_failure_cooldown(self):
        cache = self.root / 'cache'
        calls = []

        def probe(_job, _timeout):
            calls.append(threading.get_ident())
            time.sleep(0.02)
            return {'versions': {'synthesis': '1'}}

        with (
            patch.dict(os.environ, CHIPGO_PROBE_CACHE=str(cache)),
            patch.object(self.flow, '_preflight', side_effect=probe),
        ):
            with ThreadPoolExecutor(4) as pool:
                receipts = list(pool.map(lambda n: self.flow.preflight(self.root / str(n), 10), range(4)))
            self.assertEqual(len(calls), 1)
            self.assertEqual(receipts, [receipts[0]] * 4)
            refs = {
                json.loads(f.read_text())['sharedReceipt'] for f in self.root.glob('*/admission-probe.json')
            }
            self.assertEqual(len(refs), 1)
        with (
            patch.dict(os.environ, CHIPGO_PROBE_CACHE=str(self.root / 'retry')),
            patch.object(self.flow, '_preflight', side_effect=ValueError('probe_timeout')) as fn,
        ):
            for n in range(2):
                with self.assertRaisesRegex(ValueError, 'probe_timeout.*retryAfterEpoch'):
                    self.flow.preflight(self.root / str(n), 10)
            self.assertEqual(fn.call_count, 1)

    def test_stage_budget_limits(self):
        ledger = self.root / 'ledger'
        now = 1700000000
        config = {
            'directory': str(ledger),
            'startedAt': (now - 3574) * 1000,
            'limits': {'wallSeconds': 3600, 'edaCoreHours': 1},
            'reserve': {'wallSeconds': 20},
        }
        with (
            patch.dict(os.environ, CHIPGO_TASK_COST=json.dumps(config), CHIPGO_COST_PHASE='delivery'),
            patch('task_cost.time.time', return_value=now),
        ):
            self.assertEqual(effective_budget(1, 3600)['effectiveSeconds'], 26)
            with patch.dict(os.environ, CHIPGO_COST_PHASE='implementation'):
                self.assertEqual(effective_budget(1, 3600)['effectiveSeconds'], 6)
            save(ledger / 'eda-one.json', {'edaCoreHours': 0.999})
            self.assertEqual(effective_budget(1, 3600)['limitingConstraint'], 'core_hours')
            self.assertEqual(effective_budget(1, 1)['limitingConstraint'], 'stage_timeout')

    def test_vendor_errors_and_wrapper_exit_are_independent(self):
        for tool, name, message, code in [
            (
                'synthesis',
                'synthesis.log',
                'Error: /src/example_decode.sv:24: synthetic diagnostic (SYN-910)',
                'SYN-910',
            ),
            ('synthesis', 'synthesis.log', 'Error: /src/example_top.sv:38: synthetic syntax diagnostic (SYN-911)', 'SYN-911'),
            (
                'route',
                'route.log',
                '**ERROR: (ROUTE-912): Synthetic density diagnostic.',
                'ROUTE-912',
            ),
        ]:
            with self.subTest(code=code):
                step = self.root / code
                step.mkdir()
                (step / name).write_text(message + '\nCHIPGO_STAGE_DONE\n')
                (step / 'tool.log').write_text('RuntimeError: Tool ' + tool + ' rc=0, see ' + name)
                report = diagnose(self.root, step, {'diagnosticLogs': [name]}, tool)
                first = report['observations'][0]
                self.assertEqual((first['code'], first['line'], first['sha256']), (code, 1, sha(step / name)))
                self.assertEqual(report['vendorExitCode'], 0)

    def test_route_geometry_and_overlapping_checks(self):
        file = self.root / 'geometry.def'
        file.write_text(
            'DESIGN flow_implementation_stage STRING "postcts" ;\nNETS 2 ;\n- a\n+ ROUTED metal2 ;\n- b ;\nEND NETS\n'
        )
        facts = routed_geometry(file)
        self.assertEqual(
            (facts['normalNets'], facts['netsWithGeometry'], facts['designStageProperty']), (2, 1, 'postcts')
        )
        report = self.root / 'drc.lyrdb'
        report.write_text(
            '<report-database><items>'
            + "<item><category>'Antenna.metal4'</category></item>" * 2
            + "<item><category>'Antenna.metal5'</category></item>" * 4
            + '</items></report-database>'
        )
        entry = {'report': report.name, 'sha256': sha(report), 'violations': 6}
        self.assertEqual(drc_coverage(self.root, {'drc': entry, 'antenna': entry})['uniqueDrcResults'], 6)
        self.assertIsNone(
            drc_coverage(self.root, {'drc': {**entry, 'violations': 10}, 'antenna': entry})[
                'uniqueDrcResults'
            ]
        )

    def test_lvs_unresolved_rom(self):
        ref = self.root / 'reference.sp'
        ref.write_text('.SUBCKT top a b\nXrom a b EXAMPLE_DATA.HEX\n.ENDS\n')
        with self.assertRaisesRegex(ValueError, r'EXAMPLE_DATA.HEX at reference.sp:2'):
            validate_reference(ref)
        ref.write_text('.SUBCKT bram_HEXhex/example_data.hex clk\n.ENDS\nXrom bram_HEXhex/example_data.hex $PINS clk=clk\n')
        self.assertEqual(validate_reference(ref)['instances'], 1)
        lib = self.root / 'macros.sp'
        lib.write_text('.subckt mem a b\n.ends\n')
        ref.write_text('.include "macros.sp"\nXvalid a b mem PARAMS: x=1\n')
        self.assertEqual(validate_reference(ref)['instances'], 1)

    def test_historical_shared_rule_counts_remain_bound_to_the_original_report(self):
        report = self.root / 'drc.rpt'
        report.write_text('Raw report retained by the prior run\n')
        entry = {'report': report.name, 'sha256': sha(report), 'violations': 2, 'accepted': False}
        verdict = {'checks': {'drc': entry, 'antenna': entry}, 'checkCoverage': {
            'antennaSubsetOfDrc': True, 'sha256': entry['sha256'], 'uniqueDrcResults': 2,
            'antennaResults': 2, 'rules': {'antenna.metal4': 2},
        }}
        self.assertEqual(findings(self.root, verdict)['antenna']['rules'], {'antenna.metal4': 2})
        report.write_text('modified\n')
        self.assertNotIn('antenna', findings(self.root, verdict))
