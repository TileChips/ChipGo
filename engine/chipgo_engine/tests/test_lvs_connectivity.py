"""Real transistor/geometry regression, plus deterministic failure classification."""
from functools import cache
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from common import HERE, ORFS_PLATFORMS, PLATFORM_DIR, STREAM_TECH_NAME, TECHNOLOGY, sha
from lvs_blackbox import blackbox_views, prepare_blackboxes, validate_blackbox_evidence
from lvs_check import extraction_failure, diagnose_lvs, check_lvs
from lvs_sram import compare_sram_hierarchy, matching_sram_views, merge_macro_libraries
from orfs_flow import materialize_stream_tech
from physical_checks import PhysicalChecks


class LvsClassificationTests(unittest.TestCase):
    def test_macro_receipt_cannot_imply_full_coverage_or_hide_missing_instances(self):
        catalogue = dict(top='top', masters={'unit':dict(instances=2, pins={'d':[]})})
        counts = dict(instances=2, matched_instances=2, pins=1, connected_terminals=2)
        record = dict(top='top', passed=True, top_matched=True, failed_circuits=[], mode='macro_blackbox',
                      method='macro_blackbox', macro_internals_verified=False, macro_masters={'unit':counts})
        validate_blackbox_evidence(catalogue, record)
        for changed in (dict(mode='full'), dict(macro_internals_verified=True), dict(macro_masters={}),
                        dict(macro_masters={'unit':dict(counts, matched_instances=1)}),
                        dict(top_matched=False), dict(extraction_issues=['short'])):
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                validate_blackbox_evidence(catalogue, dict(record, **changed))
        failure = extraction_failure('CHIPGO_LVS_MACRO_INTERFACE: Missing macro pin metal')
        self.assertFalse(failure['transient'])
        self.assertEqual(failure['failure_class'], 'macro_view_mismatch')

    def test_macro_scope_requires_matching_frozen_and_physical_interfaces(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = dict(ADDITIONAL_LEFS=['cell.lef'], ADDITIONAL_LIBS=['cell.lib'], ADDITIONAL_GDS=['cell.gds'])
            (root/'cell.lef').write_text('MACRO unit\n CLASS BLOCK ;\n PIN d\n END d\nEND unit\n')
            (root/'cell.lib').write_text('cell (other) {}\n')
            (root/'cell.gds').touch()
            with self.assertRaisesRegex(ValueError, 'matching BLOCK'):
                blackbox_views(config, root)
            (root/'cell.lib').write_text('cell ("unit") {}\n')
            views = blackbox_views(config, root)
            self.assertEqual(views['ports'], {'unit':['d']})
            self.assertEqual(views['hashes']['/input/cell.gds'], sha(root/'cell.gds'))
            with self.assertRaisesRegex(ValueError, 'Duplicate'):
                blackbox_views(dict(config, ADDITIONAL_GDS=['cell.gds','dir::cell.gds']), root)
            deck = HERE/'platforms/nangate45/FreePDK45.lvs'
            interfaces, reference = root/'ports', root/'reference.cdl'
            definition = '.SUBCKT unit d\n.ENDS unit\n'
            reference.write_text(definition)
            for row, reason in [('BLOCK unit 1\nx 1 metal3 0 0 4 4', 'pins differ'),
                                ('BLOCK unit 1\nd 1 metal3 0 0 0 4', 'Empty'),
                                ('BLOCK top 1', 'conflicting'), ('BLOCK other 1', 'conflicting'),
                                ('BLOCK unit 0', 'conflicting'), ('', 'Missing')]:
                interfaces.write_text('1000\n' + row)
                with self.subTest(row=row), self.assertRaisesRegex(ValueError, reason):
                    prepare_blackboxes(views, interfaces, reference, deck, 'top', root)
            interfaces.write_text('1000\nBLOCK unit 1\nd 1 metal3 0 0 4 4\n')
            reference.write_text(definition * 2)
            with self.assertRaisesRegex(ValueError, 'conflicting'):
                prepare_blackboxes(views, interfaces, reference, deck, 'top', root)

    def test_execution_receipt_and_error_both_identify_connectivity_failure(self):
        class Checks:
            receipts={}
            def run(self,stage,argv,log,reports,timeout):
                if stage=='lvs_compare':
                    log.write_text('Errors encountered during netlist extraction:\n[must-connect] NWELL has no pin')
                    self.receipts[stage]={'status':'process_error','returncode':1}
                    raise ValueError('process_error')
            def outcome(self,stage,status,**fields):
                self.receipts[stage].update(status=status,**fields)
        with tempfile.TemporaryDirectory() as tmp:
            work=Path(tmp);out=work/'verification-01';out.mkdir()
            (out/'reference.cdl').write_text('.SUBCKT top VDD VSS\n.ENDS top\n')
            (work/'input').mkdir()
            (work/'input/config.json').write_text('{}')
            checks=Checks()
            with patch('lvs_check.docker',return_value=['docker','run','image']):
                with self.assertRaisesRegex(ValueError,'connectivity_error'):
                    check_lvs(work,out,work/'top.gds',work/'top.odb','top',checks)
            self.assertEqual(checks.receipts['lvs_compare']['status'],'connectivity_error')
            self.assertFalse(checks.receipts['lvs_compare']['transient'])

    def test_unresolved_well_is_not_a_retryable_tool_crash(self):
        text='Errors encountered during netlist extraction:\n[must-connect] NWELL has no pin'
        result=extraction_failure(text)
        self.assertEqual(result['status'],'connectivity_error')
        self.assertFalse(result['transient'])
        result['returncode']=1
        self.assertFalse(diagnose_lvs({'lvs_compare':result},None)['transient'])
        self.assertIsNone(extraction_failure('segmentation fault'))

    def test_reserved_extraction_layer_fails_closed(self):
        result=extraction_failure('CHIPGO_LVS_RESERVED_LAYER: already present')
        self.assertEqual(result['status'],'invalid_input')
        self.assertFalse(result['transient'])
        result=extraction_failure("Can't find a schematic counterpart for the top cell INV_TEST")
        self.assertEqual(result['status'],'reference_error')
        self.assertFalse(result['transient'])

    def test_sram_retry_requires_a_failed_macro_and_unambiguous_frozen_views(self):
        with tempfile.TemporaryDirectory() as tmp:
            inputs=Path(tmp)
            for name in ('sram.gds','sram.cdl','other.gds','other.cdl'):
                (inputs/name).touch()
            config=dict(ADDITIONAL_GDS=['dir::sram.gds'], ADDITIONAL_CDL=['dir::sram.cdl'])
            macro=dict(layout='sram', reference='SRAM', status='Skipped')
            failed=dict(passed=False, failed_circuits=[macro], extraction_issues=[])
            with patch('lvs_sram.TECHNOLOGY',ORFS_PLATFORMS['nangate45']):
                self.assertEqual(matching_sram_views(config,inputs,failed),
                                 ('sram',inputs/'sram.gds',inputs/'sram.cdl'))
                for receipt in ({**failed,'passed':True}, {**failed,'extraction_issues':[{'net':'VSS'}]},
                                {**failed,'failed_circuits':[{**macro,'reference':None}]}):
                    self.assertIsNone(matching_sram_views(config,inputs,receipt))
                multiple={**failed,'failed_circuits':[macro,{**macro,'layout':'other','reference':'OTHER'}]}
                both={'ADDITIONAL_GDS':['sram.gds','other.gds'],'ADDITIONAL_CDL':['sram.cdl','other.cdl']}
                expected=[(name,inputs/(name+'.gds'),inputs/(name+'.cdl')) for name in ('other','sram')]
                self.assertEqual(matching_sram_views(both,inputs,multiple),expected)
                self.assertEqual(matching_sram_views(both,inputs,{**failed,'matched_circuits':['other']}),expected)
                for key in both:
                    ambiguous={**both,key:[*both[key],both[key][0]]}
                    self.assertIsNone(matching_sram_views(ambiguous,inputs,multiple))
            with patch('lvs_sram.TECHNOLOGY',ORFS_PLATFORMS['sky130hd']):
                self.assertIsNone(matching_sram_views(config,inputs,failed))

    def test_shared_devices_require_identical_original_cdl(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            files=[root/'a.cdl',root/'b.cdl']
            shared=b'.SUBCKT bitcell D G S B\nM1 D G S B nmos W=1u L=50n\n.ENDS bitcell\n'
            for path in files:
                path.write_bytes(shared+f'.subckt {path.stem} D G S B\nXcell D G S B bitcell\n.ends\n'.encode())
            original=[sha(path) for path in files]
            merge_macro_libraries(files,root/'combined.cdl')
            self.assertEqual((root/'combined.cdl').read_bytes().count(shared),1)
            self.assertEqual(original,[sha(path) for path in files])
            files[1].write_bytes(files[1].read_bytes().replace(b'W=1u', b'W=2u'))
            with self.assertRaisesRegex(ValueError,'Conflicting macro CDL'):
                merge_macro_libraries(files,root/'combined.cdl')

    def test_chip_retry_keeps_hierarchical_evidence_and_uses_actual_transistor_result(self):
        with tempfile.TemporaryDirectory() as tmp:
            work=Path(tmp); out=work/'verification-01'; out.mkdir()
            (out/'reference.cdl').write_text('.SUBCKT top VDD VSS\n.ENDS top\n')
            inputs=work/'input'; inputs.mkdir()
            (inputs/'config.json').write_text('{}')
            checks=Mock()
            native=dict(passed=False, top_matched=False, failed_circuits=[{'layout':'macro'}],
                        report='verification-01/layout.lvsdb', report_sha256='native-hash')
            for passed in (True, False):
                with (patch('lvs_check.docker',return_value=['docker','run','image']),
                      patch('lvs_check.matching_sram_views',return_value=('macro',None,None)),
                      patch('lvs_check.compare_sram_hierarchy',return_value=(out/'lvs-sram.json',
                          out/'layout-sram.lvsdb',{'method':'sram_transistor_topology'})),
                      patch('lvs_check.lvs_result',side_effect=[native, {'passed':passed}])):
                    result=check_lvs(work,out,work/'top.gds',work/'top.odb','top',checks)
                self.assertIs(result['passed'],passed)
                self.assertEqual(result['hierarchical_comparison'],native)


class MatcherEnvironmentTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which('ruby'), 'Ruby is required to exercise the KLayout matcher invocation')
    def test_system_python_ignores_embedded_python_home(self):
        script = (HERE/'lvs/sram_comparison.rb').read_text()
        launch = next(line for line in script.splitlines() if 'system($python,' in line)
        program = '$python, $matcher, $work = ARGV\n' + launch
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            graph = 'N\t0\tA\nN\t1\tB\nP\t0\tA\nP\t1\tB\nM\tNMOS\t0.1\t0.2\t0\t1\t0\t1\n'
            for name in ('layout.tsv', 'reference.tsv'):
                (root/name).write_text(graph)
            command = ['ruby', '-e', program, sys.executable, str(HERE/'lvs/sram_topology.py'), tmp]
            env = dict(os.environ, PYTHONHOME=str(root/'embedded'), PYTHONPATH=tmp)
            subprocess.run(command, env=env, check=True, timeout=30)
            self.assertEqual(json.loads((root/'topology.json').read_text())['transistors'], 1)
            (root/'reference.tsv').write_text(graph.replace('NMOS', 'PMOS'))
            bad = subprocess.run(command, env=env, capture_output=True, timeout=30)
            self.assertNotEqual(bad.returncode, 0)
            self.assertIn(b'Transistor types', bad.stderr)


def sram_reference(cdl, master):
    """Count MOS cards through the original OpenRAM hierarchy independently of KLayout."""
    circuits = {}
    text = re.sub(r'\n[ \t]*\+[ \t]*', ' ', cdl.read_text(encoding='utf-8')).upper()
    for line in text.splitlines():
        fields = line.split()
        if not fields or fields[0].startswith('*'):
            continue
        if fields[0] == '.SUBCKT':
            name = fields[1]
            if name in circuits:
                raise ValueError(f'Duplicate CDL circuit {name}')
            devices = []
            circuits[name] = fields[2:], devices
        elif fields[0].startswith('M'):
            devices.append(None)
        elif fields[0].startswith('X'):
            devices.append(fields[-1])
        elif fields[0] != '.ENDS':
            raise ValueError(f'Unsupported OpenRAM CDL statement {fields[0]}')

    @cache
    def count(name):
        return sum(count(cell) if cell else 1 for cell in circuits[name][1])

    return circuits[master.upper()][0], count(master.upper())


@unittest.skipUnless(os.environ.get('CHIPGO_LVS_INTEGRATION')=='1',
                     'Set CHIPGO_LVS_INTEGRATION=1 inside the EDA image')
class LvsPhysicalTests(unittest.TestCase):
    def test_openroad_rejects_floating_macro_supplies(self):
        from toolchain import OPENROAD
        with tempfile.TemporaryDirectory(prefix='chipgo-lvs-power-') as tmp:
            root = Path(tmp)
            (root/'pins.def').write_text('VERSION 5.8 ;\nDESIGN probe ;\nUNITS DISTANCE MICRONS 2000 ;\n'
                'DIEAREA ( 0 0 ) ( 6000 6000 ) ;\nCOMPONENTS 1 ;\n'
                '- u unit + FIXED ( 0 0 ) N ;\nEND COMPONENTS\nEND DESIGN\n')
            (root/'check.tcl').write_text(f'read_lef {{{PLATFORM_DIR/TECHNOLOGY["files"]["techLef"]}}}\n'
                f'read_lef pins.lef\nread_def pins.def\nsource {{{HERE/"lvs/blackbox.tcl"}}}\n')
            for kind in ('POWER','GROUND'):
                with self.subTest(kind=kind):
                    (root/'pins.lef').write_text('VERSION 5.7 ;\nMACRO unit\n CLASS BLOCK ;\n SIZE 1 BY 1 ;\n'
                        f' PIN rail\n  DIRECTION INOUT ;\n  USE {kind} ;\n  PORT\n   LAYER metal3 ;\n'
                        '   RECT 0 0 0.1 0.2 ;\n  END\n END rail\nEND unit\nEND LIBRARY\n')
                    result = subprocess.run([OPENROAD, '-exit', 'check.tcl'], cwd=root,
                                            capture_output=True, text=True, timeout=30)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(f'CHIPGO_LVS_MACRO_SUPPLY: u/rail requires a connected {kind} net',
                                  result.stdout + result.stderr)

    def test_def_export_excludes_placement_markers_and_preserves_real_vias(self):
        from toolchain import KLAYOUT
        with tempfile.TemporaryDirectory(prefix='chipgo-stream-') as tmp:
            root = Path(tmp)
            source = TECHNOLOGY['files']['streamTech']
            frozen = root/'stage-toolchain/platforms/nangate45'/source
            frozen.parent.mkdir(parents=True)
            shutil.copyfile(PLATFORM_DIR/source, frozen)
            folder = root/'implementation'
            folder.mkdir()
            materialize_stream_tech(folder)
            rendered = folder/STREAM_TECH_NAME
            process = subprocess.run([KLAYOUT, '-b', '-r', str(HERE/'tests/fixtures/stream_placement_probe.py'),
                                      '-rd', 'root_dir='+tmp, '-rd', 'source_tech='+str(frozen),
                                      '-rd', 'output_tech='+str(rendered),
                                      '-rd', 'tech_lef='+str(PLATFORM_DIR/TECHNOLOGY['files']['techLef'])],
                                     capture_output=True, text=True, timeout=60)
            self.assertEqual(process.returncode, 0, process.stderr)
            rendered.write_text(frozen.read_text())
            with self.assertRaisesRegex(ValueError, 'Frozen KLayout technology changed'):
                materialize_stream_tech(folder)
            frozen.write_text('changed')
            with self.assertRaisesRegex(ValueError, 'Unexpected KLayout technology'):
                materialize_stream_tech(folder)

    def test_blackbox_compares_multishape_terminals_and_rejects_opens_swaps_and_missing_metal(self):
        from toolchain import KLAYOUT
        with tempfile.TemporaryDirectory(prefix='chipgo-lvs-pins-') as tmp:
            root = Path(tmp)
            def run(script, **parameters):
                args = [arg for key, value in parameters.items() for arg in ('-rd', f'{key}={value}')]
                return subprocess.run([KLAYOUT, '-b', '-r', str(script), *args], timeout=60,
                                      capture_output=True, text=True)
            fixture = run(HERE/'tests/fixtures/macro_pin_probe.py', root_dir=tmp)
            self.assertEqual(fixture.returncode, 0, fixture.stderr)
            pins = ['d[0]', 'd[1]', 'VDD', 'VSS', 'q']
            interfaces, reference = root/'ports', root/'reference.cdl'
            interfaces.write_text('1000\nBLOCK unit 1\nSUPPLY VDD\nSUPPLY VSS\n' + ''.join(
                f'{pin} 1 metal3 {x} 0 {x + 100} 200\n' for pin, x in zip(pins+['VDD'], range(0,2400,400))))
            reference.write_text('* terminal test\n.SUBCKT unit d[0] d[1] VDD VSS q\n.ENDS unit\n'
                                 '.SUBCKT TOP T0 T1 T2 T3\nX1 T0 T1 T2 T3 _unconnected_0 unit\n.ENDS TOP\n')
            views = dict(ports={'unit':pins}, layouts=[str(root/'pins.gds')], hashes={})
            catalogue, deck = prepare_blackboxes(views, interfaces, reference,
                HERE/'platforms/nangate45/FreePDK45.lvs', 'TOP', root)
            for case in ('connected','open','swapped','short','missing'):
                with self.subTest(case=case):
                    report, receipt = root/(case+'.lvsdb'), root/(case+'.json')
                    comparison = run(deck, input=root/(case+'.gds'), schematic=reference,
                                     lvs_report=report, macro_catalogue=catalogue)
                    if case == 'missing':
                        self.assertNotEqual(comparison.returncode, 0)
                        self.assertIn('Missing macro pin metal', comparison.stderr)
                        continue
                    self.assertEqual(comparison.returncode, 0, comparison.stderr)
                    review = run(HERE/'lvs/read_report.py', expected_top='TOP', lvs_report=report,
                                 receipt=receipt, macro_catalogue=catalogue)
                    self.assertEqual(review.returncode, 0, review.stderr)
                    record = json.loads(receipt.read_text())
                    self.assertEqual(record['passed'], case == 'connected', record)
                    self.assertIs(record['macro_internals_verified'], False)
                    if record['passed']:
                        self.assertEqual(record['macro_masters']['unit']['connected_terminals'], 4)
                        # The unused fifth terminal is legal as a signal only.
                        changed = json.loads(catalogue.read_text())
                        changed['masters']['unit']['supplies'].append('Q')
                        supply = root/'supply.json'
                        supply.write_text(json.dumps(changed))
                        verdict = run(HERE/'lvs/read_report.py', expected_top='TOP', lvs_report=report,
                                      receipt=receipt, macro_catalogue=supply)
                        self.assertEqual(verdict.returncode, 0, verdict.stderr)
                        self.assertFalse(json.loads(receipt.read_text())['passed'])

    def sram_views(self, *, pair):
        root = Path(os.environ['CHIPGO_LVS_SRAM_VIEWS']).resolve(strict=True)
        catalog = json.loads((root/'catalog.json').read_text(encoding='utf-8'))
        self.assertEqual(catalog['pdk'], 'nangate45')
        masters = catalog['masters']
        names = sorted((name for name, spec in masters.items() if spec['model'] == 'OpenRAM-FreePDK45'),
                       key=lambda name: (masters[name]['depth'] * masters[name]['width'], name))
        self.assertGreaterEqual(len(names), 2 if pair else 1)
        views, expected = [], {}
        for name in (names[:2] if pair else names[-1:]):
            self.assertRegex(name, r'^[a-zA-Z_][a-zA-Z0-9_]*$')
            spec = masters[name]
            self.assertEqual(spec['cell'], name)
            gds, cdl = root/(name+'.gds'), root/(name+'.cdl')
            for file in (gds, cdl):
                self.assertEqual(sha(file), spec['files'][file.suffix[1:]])
            ports, transistors = sram_reference(cdl, name)
            self.assertEqual(len(ports), sum(abs(width) for width in spec['pins'].values()) + 2)
            self.assertEqual(set(ports[-2:]), {'VDD', 'VSS'})
            self.assertGreater(transistors, 0)
            views.append((name, gds, cdl))
            expected[name] = ports, transistors
        return views, expected

    @unittest.skipUnless(os.environ.get('CHIPGO_LVS_SRAM_VIEWS'),
                         'Set CHIPGO_LVS_SRAM_VIEWS to a Nangate45 OpenRAM catalog directory')
    def test_two_real_srams_reject_swapped_top_connections(self):
        from toolchain import KLAYOUT

        views, expected = self.sram_views(pair=True)
        argv = [KLAYOUT, '-b']
        with tempfile.TemporaryDirectory(prefix='chipgo-multi-sram-') as tmp:
            work = Path(tmp)
            library, catalogue = work/'library.cdl', work/'views.json'
            merge_macro_libraries([ref for _, _, ref in views], library)
            catalogue.write_text(json.dumps([[str(gds), str(ref)] for _, gds, ref in views]))
            subprocess.run(argv+['-r',str(HERE/'tests/fixtures/nangate45_sram_wrapper.py'),
                '-rd','root_dir='+tmp,'-rd','catalogue='+str(catalogue),'-rd','library='+str(library)],
                check=True, timeout=180)
            gds = work/'connected.gds'
            for case in ('wrapper', 'swapped'):
                out = work/('verification-'+case)
                out.mkdir()
                checks = PhysicalChecks(work, out, 1800, {'gds': {'sha256': sha(gds)}},
                                        time.monotonic(), project_progress=False)
                receipt, _, evidence = compare_sram_hierarchy(out, checks, argv,
                    HERE/'platforms/nangate45/FreePDK45.lvs', 'SRAM_AUDIT_TOP', gds, work/(case+'.cdl'), views)
                result = json.loads(receipt.read_text())
                self.assertEqual(result['passed'], case == 'wrapper', result)
                self.assertEqual(result['top_matched'], case == 'wrapper', result)
                self.assertEqual(result['top_pins'], sum(len(ports) for ports, _ in expected.values()))
                self.assertEqual(json.loads((out/'topology.json').read_text())['masters'], evidence['sram_masters'])
                for name, (ports, transistors) in expected.items():
                    topology = evidence['sram_masters'][name]['sram_topology']
                    self.assertEqual(topology['pins'], len(ports))
                    self.assertEqual(topology['transistors'], transistors)
                if case == 'swapped':
                    swapped = expected[views[0][0]][0][:2]
                    self.assertEqual(result['unmatched_ports'], ['M0_'+port for port in swapped])

    @unittest.skipUnless(os.environ.get('CHIPGO_LVS_SRAM_VIEWS'),
                         'Set CHIPGO_LVS_SRAM_VIEWS to a Nangate45 OpenRAM catalog directory')
    def test_real_sram_wrapper_requires_full_chip_match(self):
        from toolchain import KLAYOUT

        views, expected = self.sram_views(pair=False)
        master, macro_gds, macro_cdl = views[0]
        ports, transistors = expected[master]
        argv = [KLAYOUT, '-b']
        deck = HERE/'platforms/nangate45/FreePDK45.lvs'
        with tempfile.TemporaryDirectory(prefix='chipgo-sram-lvs-') as tmp:
            work = Path(tmp)
            subprocess.run(argv+['-r',str(HERE/'tests/fixtures/nangate45_sram_wrapper.py'),
                '-rd','root_dir='+str(work),'-rd','macro_gds='+str(macro_gds),
                '-rd','macro_cdl='+str(macro_cdl)], check=True, timeout=180)
            reference = work/'wrapper.cdl'
            source_files = (macro_gds, macro_cdl, reference, work/'connected.gds', work/'tampered.gds')
            digests = {path: sha(path) for path in source_files}
            for name in ('tampered', 'connected'):
                with self.subTest(wrapper=name):
                    gds = work/(name+'.gds')
                    out = work/('verification-'+name)
                    out.mkdir()
                    checks = PhysicalChecks(work, out, 1800, {'gds': {'sha256': digests[gds]}},
                                            time.monotonic(), project_progress=False)
                    args = (out, checks, argv, deck, 'SRAM_AUDIT_TOP', gds, reference,
                            (master, macro_gds, macro_cdl))
                    if name == 'tampered':
                        with self.assertRaisesRegex(ValueError, 'lvs_sram_prepare'):
                            compare_sram_hierarchy(*args)
                        self.assertIn('Integrated SRAM geometry or port labels differ',
                                      (out/'lvs-sram-normalize.log').read_text())
                        self.assertNotIn('lvs_sram_compare', checks.receipts)
                    else:
                        receipt, _, evidence = compare_sram_hierarchy(*args)
                        result = json.loads(receipt.read_text())
                        self.assertTrue(result['passed'], result)
                        self.assertTrue(result['top_matched'], result)
                        self.assertEqual(result['top_pins'], len(ports))
                        self.assertEqual(evidence['sram_topology']['pins'], len(ports))
                        self.assertEqual(evidence['sram_topology']['transistors'], transistors)
                        self.assertEqual(json.loads((out/'topology.json').read_text()), evidence['sram_topology'])
            self.assertEqual(digests, {path: sha(path) for path in source_files})

    def test_physical_taps_and_real_disconnects(self):
        from toolchain import KLAYOUT
        argv=[KLAYOUT, '-b']
        with tempfile.TemporaryDirectory(prefix='chipgo-lvs-') as tmp:
            root=Path(tmp)
            for ext in ('gds','cdl'):
                shutil.copyfile(PLATFORM_DIR/ext/('NangateOpenCellLibrary.'+ext), root/('library.'+ext))
            subprocess.run(argv+['-r',str(HERE/'tests/fixtures/nangate45_lvs_taps.py'),
                                '-rd','root_dir='+str(root)],check=True,timeout=30)
            cdl=(root/'library.cdl').read_text()+'\n.SUBCKT INV_TEST A ZN VDD VSS\nXi A ZN VDD VSS INV_X1\n.ENDS INV_TEST\n'
            (root/'reference.cdl').write_text(cdl)
            missing,n=re.subn(r'(?ims)^\.SUBCKT INV_X1\b.*?^\.ENDS[^\n]*\n','',cdl)
            self.assertEqual(n,1)
            (root/'missing.cdl').write_text(missing)
            results=[]
            for mode in ('connected','isolated','tap_open','tap_power_open','label','short','signal_open','missing_cell'):
                with self.subTest(mode=mode):
                    gds=root/('connected.gds' if mode=='missing_cell' else mode+'.gds')
                    reference=root/('missing.cdl' if mode=='missing_cell' else 'reference.cdl')
                    original_hash=sha(gds)
                    log=root/(mode+'.log');report=root/(mode+'.lvsdb');receipt=root/(mode+'.json')
                    with log.open('w') as stream:
                        process=subprocess.run(argv+['-r',str(HERE/'platforms/nangate45/FreePDK45.lvs'),'-rd','input='+str(gds),
                            '-rd','schematic='+str(reference),'-rd','lvs_report='+str(report)],
                            stdout=stream,stderr=stream,timeout=60)
                    if process.returncode:
                        failure=extraction_failure(log.read_text())
                        self.assertIsNotNone(failure,log.read_text())
                        passed=False;data=failure
                    else:
                        subprocess.run(argv+['-r',str(HERE/'lvs/read_report.py'),'-rd','expected_top=INV_TEST',
                            '-rd','input_gds='+str(gds),'-rd','lvs_report='+str(report),'-rd','receipt='+str(receipt)],check=True,timeout=60)
                        data=json.loads(receipt.read_text());passed=data['passed']
                    self.assertEqual(passed,mode=='connected',data)
                    self.assertEqual(sha(gds),original_hash,'Extraction must not rewrite the physical GDS')
                    if mode=='connected':
                        self.assertEqual(data['well_tie_evidence']['ntie_contact_regions'],2)
                        self.assertEqual(data['well_tie_evidence']['ptie_contact_regions'],2)
                    results.append(dict(mode=mode,passed=passed,receipt=data))
            output=os.environ.get('CHIPGO_LVS_TEST_OUTPUT')
            if output:
                Path(output).write_text(json.dumps(results,indent=2))


if __name__=='__main__':unittest.main()
