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
from common import HERE, LOCAL_IMAGE, ORFS_PLATFORMS, PINS, PLATFORM_DIR, sha
from lvs_check import extraction_failure, diagnose_lvs, check_lvs
from lvs_sram import compare_sram_hierarchy, matching_sram_views, merge_macro_libraries
from physical_checks import PhysicalChecks


class LvsClassificationTests(unittest.TestCase):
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
            with patch('lvs_check.docker',return_value=['docker','run','image']),patch('lvs_check.klayout_command',return_value=['klayout']):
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
                      patch('lvs_check.klayout_command',return_value=['klayout']),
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
                     'Set CHIPGO_LVS_INTEGRATION=1 with pinned Docker and native KLayout')
class LvsPhysicalTests(unittest.TestCase):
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
        from klayout_runtime import command

        views, expected = self.sram_views(pair=True)
        argv = command()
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
        from klayout_runtime import command

        views, expected = self.sram_views(pair=False)
        master, macro_gds, macro_cdl = views[0]
        ports, transistors = expected[master]
        argv = command()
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
        from klayout_runtime import command
        argv=command()
        with tempfile.TemporaryDirectory(prefix='chipgo-lvs-') as tmp:
            root=Path(tmp)
            subprocess.run(['docker','run','--rm','--pull=never','--platform',PINS['architecture'],'--network','none','-v',str(root)+':/test',
                '--entrypoint','sh',LOCAL_IMAGE,'-c',
                'cp '+str(PLATFORM_DIR)+'/gds/NangateOpenCellLibrary.gds /test/library.gds; '+
                'cp '+str(PLATFORM_DIR)+'/cdl/NangateOpenCellLibrary.cdl /test/library.cdl'],check=True,timeout=30)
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
