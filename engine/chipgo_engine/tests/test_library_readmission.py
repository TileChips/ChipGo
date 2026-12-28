"""Only independently attributed cell geometry can suggest a fresh synthesis."""
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from common import PLATFORM, TECHNOLOGY, save, sha
from optimization.repair import library_readmission
from orfs_control import repair_options
from orfs_flow import config_text
from repair_policy import validate_changes
from test_verifier import fixture


class LibraryReadmissionTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        work, config = fixture(Path(folder.name))
        config.update(ANTENNA_BUFFER_PORTS=['clk'], ADDITIONAL_DONT_USE_CELLS=['OLD_X1'])
        self.e = SimpleNamespace(work=work, config=config, job=work.parent, physical_only=True,
                                 attempt=1, max_attempts=3, physical_stage_index=0)
        save(work/'input/config.json', config)
        save(work/'input/implementation-intent.json', {'source': 'selected-config'})
        save(work/'input/task-requirements.json', {'executionPolicy': {}})
        self.lock()
        self.assets = work/'stage-toolchain/platforms'/PLATFORM
        assets = dict(cellLef='''MACRO LOGIC_X2
  CLASS CORE ;
  SIZE 3 BY 2 ;
  LAYER metal1 ;
  RECT 1.1 0.3 1.7 0.6 ;
  RECT 1.75 0.65 2.1 1.0 ;
END LOGIC_X2
MACRO LOGIC_X1
  CLASS CORE ;
  SIZE 3 BY 2 ;
END LOGIC_X1
''', liberty='''cell (LOGIC_X1) {
  pin (A) {direction : input;}
  pin (Y) {direction : output; function : "!A";}
}
cell (LOGIC_X2) {
  pin (A) {direction : input;}
  pin (Y) {direction : output; function : "!(!(!A))";}
}
''', gds='cells', drc='rules')
        hashes = {}
        for key, content in assets.items():
            name = TECHNOLOGY['files'][key]
            asset = self.assets/name
            asset.parent.mkdir(parents=True, exist_ok=True)
            asset.write_text(content)
            hashes[name] = sha(asset)
        trusted = patch.dict(TECHNOLOGY['assetHashes'], hashes)
        trusted.start()
        self.addCleanup(trusted.stop)
        self.artifacts = {}
        for key, data in [('def', 'COMPONENTS 1 ;\n- inst LOGIC_X2 + PLACED ( 0 0 ) N ;\nEND COMPONENTS\n'),
                          ('gds', 'layout')]:
            target = work/f'final.{key}'
            target.write_text(data)
            self.artifacts[key] = dict(path=target.name, sha256=sha(target))
        self.report = work/'drc.lyrdb'
        self.report.write_text(f"""<report-database><top-cell>top</top-cell>
<description>{TECHNOLOGY['drcDescription']}</description><items>
<item><cell>LOGIC_X2</cell><category>'METAL1.5'</category>
<values><value>edge-pair: (1.65,0.6;1.7,0.6)/(1.8,0.65;1.75,0.65)</value></values>
</item></items></report-database>""")
        self.layout = dict(tool='KLayout', deck=TECHNOLOGY['files']['drc'], violations=1,
                           categories={"'METAL1.5'": 1}, report=self.report.name,
                           report_sha256=sha(self.report), gds_sha256=self.artifacts['gds']['sha256'])
        self.verdict = dict(passed=False, rtl2gds_complete=True, failed_physical=['route_or_klayout_drc'],
                            artifacts=self.artifacts, layout_verification=self.layout,
                            measured_repairs={'ANTENNA_BUFFER_PORTS': ['clk', 'din[0]']})
        save(work/'verdict.json', self.verdict)

    def lock(self):
        save(self.e.work/'input-lock.json', {p.name: sha(p) for p in (self.e.work/'input').iterdir()})

    def test_policy_is_read_only_and_preserves_exclusions_and_previous_ports(self):
        def inventory():
            return {p: sha(p) for p in self.e.work.rglob('*') if p.is_file()}
        before = inventory()
        bridge = SimpleNamespace(engine=self.e, verdict=self.verdict, stage_failure=lambda: None,
                                 automatic_repair=lambda failure: None, state=lambda: {})
        with patch('orfs_control.checkpoints.available', return_value={}), \
                patch('orfs_control.orfs_exploration.options', return_value={}):
            plan = repair_options(bridge, {}, True)['readmission_repair']
            self.assertNotIn('readmission_repair', repair_options(bridge, {}, False))
        self.assertEqual(before, inventory())
        self.assertNotIn('changes', plan)
        self.assertEqual(plan['cells'], [dict(cell='LOGIC_X2', instances=1, markers=1, rules=['METAL1.5'])])
        merge = plan['config_merge']
        self.assertEqual(merge['ANTENNA_BUFFER_PORTS'], ['clk', 'din[0]'])
        self.assertEqual(merge['ADDITIONAL_DONT_USE_CELLS'], ['OLD_X1', 'LOGIC_X2'])
        with self.assertRaisesRegex(ValueError, 'READMISSION_REQUIRED'):
            validate_changes(merge)
        rendered = config_text({**self.e.config, **merge}, self.e.work/'input')
        self.assertIn(' '.join([*TECHNOLOGY['defaultExclusions'], 'OLD_X1', 'LOGIC_X2']), rendered)

    def test_requires_exact_local_edges_and_def_placement(self):
        original = self.report.read_text()
        for old, new in [('1.7,0.6', '1.72,0.6'), ('LOGIC_X2', 'top'), ('1.8,0.65', '3.1,0.65'),
                         ('1.65,0.6', '1.65,0.5')]:
            self.report.write_text(original.replace(old, new))
            self.layout['report_sha256'] = sha(self.report)
            self.assertIsNone(library_readmission(self.e, self.verdict))
        self.report.write_text(original)
        self.layout['report_sha256'] = sha(self.report)
        final = self.e.work/'final.def'
        final.write_text(final.read_text().replace('LOGIC_X2', 'LOGIC_X1'))
        self.artifacts['def']['sha256'] = sha(final)
        self.assertIsNone(library_readmission(self.e, self.verdict))

    def test_respects_locks_budget_and_tamper_checks(self):
        self.e.max_attempts = 1
        self.assertIsNone(library_readmission(self.e, self.verdict))
        self.e.max_attempts = 3
        contract = self.e.work/'input/task-requirements.json'
        save(contract, {'executionPolicy': {'physical_locks': {'ADDITIONAL_DONT_USE_CELLS': ['OLD_X1']}}})
        self.lock()
        self.assertIsNone(library_readmission(self.e, self.verdict))
        save(contract, {'executionPolicy': {}})
        self.assertIsNone(library_readmission(self.e, self.verdict))
        self.lock()
        lib = self.assets/TECHNOLOGY['files']['liberty']
        lib.write_text(lib.read_text().replace('"!A"', '"A"'))
        self.assertIsNone(library_readmission(self.e, self.verdict))
        TECHNOLOGY['assetHashes'][TECHNOLOGY['files']['liberty']] = sha(lib)
        self.assertIsNone(library_readmission(self.e, self.verdict))
