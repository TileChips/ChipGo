"""Frozen project hooks, power simulation policy and evidence-based DRC reviews."""
from pathlib import Path
import hashlib
import tempfile
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET

from common import save, sha
from orfs_flow import config_text, freeze_stage_hooks, TCL_FIELDS
from parallel_drc import well_review_result
from repair_policy import change_plan
from test_verifier import fixture
import workload_sim


class ProjectHooks(unittest.TestCase):
    def test_complete_step_matrix_and_script_inputs(self):
        from stage_artifacts import STAGES, stage_tcl_fields
        self.assertEqual(set().union(*(stage_tcl_fields(stage) for stage in STAGES)), TCL_FIELDS)
        self.assertIn('PRE_DETAIL_ROUTE_TCL',stage_tcl_fields('route'))
        stages = ('SYNTH FLOORPLAN MACRO_PLACE TAPCELL PDN GLOBAL_PLACE_SKIP_IO IO_PLACEMENT '
                  'GLOBAL_PLACE RESIZE DETAIL_PLACE CTS GLOBAL_ROUTE DETAIL_ROUTE FILLCELL '
                  'DENSITY_FILL FINAL_REPORT').split()
        expected = {f'{when}_{stage}_TCL' for stage in stages for when in ('PRE','POST')}
        self.assertEqual(expected, {key for key in TCL_FIELDS if key.startswith(('PRE_','POST_'))})
        self.assertEqual(set(change_plan(dict.fromkeys(TCL_FIELDS))['readmission']), TCL_FIELDS)
        with tempfile.TemporaryDirectory() as tmp:
            work, config = fixture(Path(tmp))
            inputs = work/'input'
            folder = work/'implementation'
            folder.mkdir()
            (inputs/'step.tcl').write_text('puts checking')
            for key in TCL_FIELDS:
                target = 'LAYER_PARASITICS_FILE' if key == 'SET_RC_TCL' else key
                result = config_text({**config, key:'dir::step.tcl'}, inputs, folder=folder)
                if target == 'POST_PDN_TCL':
                    combined = 'combined_POST_PDN_TCL.tcl'
                    self.assertIn('export POST_PDN_TCL = /work/implementation/'+combined+'\n', result)
                    self.assertEqual((folder/combined).read_text().splitlines(),
                                     ['source /input/step.tcl', 'source /chipgo/pdn_connectivity.tcl'])
                else:
                    self.assertIn('export '+target+' = /input/step.tcl\n', result)
            for bad in ('missing.tcl','../step.tcl','top.v','$(shell id).tcl',['step.tcl']):
                with self.assertRaises(ValueError):
                    config_text(dict(config, PRE_DETAIL_ROUTE_TCL=bad), inputs)

    def test_macro_checks_do_not_shadow_power_checks_or_project_hooks(self):
        with tempfile.TemporaryDirectory() as tmp:
            work, config = fixture(Path(tmp))
            folder = work/'implementation'
            folder.mkdir()
            inputs = work/'input'
            self.assertIn('export POST_PDN_TCL = /chipgo/pdn_connectivity.tcl\n',
                          config_text(config, inputs))
            (inputs/'step.tcl').write_text('puts checking')
            config.update(POST_PDN_TCL='step.tcl', MACRO_PLACEMENTS=[
                dict(instance='memory', x_um=1, y_um=1, orientation='R0')])
            config_text(config, inputs, folder=folder)
            freeze_stage_hooks(config, folder, False)
            self.assertEqual((folder/'combined_POST_PDN_TCL.tcl').read_text().splitlines(),
                             ['source /input/step.tcl', 'source /work/implementation/VERIFY_MACRO_PLACEMENTS.tcl'])
            hook = (folder/'VERIFY_MACRO_PLACEMENTS.tcl').read_text().splitlines()
            self.assertIn('macro_placements verify', hook[-2])
            self.assertEqual(hook[-1], 'source /chipgo/pdn_connectivity.tcl')

    def test_invalid_literal_script_fails_before_execution(self):
        with tempfile.TemporaryDirectory() as tmp:
            work, config = fixture(Path(tmp))
            inputs = work/'input'
            (inputs/'step.tcl').write_text('set layers [dbGet top.layers]')
            with self.assertRaisesRegex(ValueError, 'TCL_PREFLIGHT: PRE_CTS_TCL.*dbGet'):
                config_text(dict(config, PRE_CTS_TCL='step.tcl'), inputs)

    def test_macro_grid_is_a_default_not_a_project_override(self):
        with tempfile.TemporaryDirectory() as tmp:
            work, config = fixture(Path(tmp))
            inputs = work/'input'
            self.assertNotIn('export PDN_TCL = ', config_text(config, inputs))
            (inputs/'cell.lef').touch()
            config.update(ADDITIONAL_LEFS=['cell.lef'])
            self.assertIn('export PDN_TCL = /chipgo/nangate45/macro_grid.tcl\n', config_text(config, inputs))
            (inputs/'grid.tcl').write_text('define_pdn_grid -macro -name bank -default')
            text = config_text(dict(config, PDN_TCL='grid.tcl'), inputs)
            self.assertNotIn('macro_grid.tcl', text)
            self.assertIn('export PDN_TCL = /input/grid.tcl\n', text)
            self.assertIn('export POST_PDN_TCL = /chipgo/pdn_connectivity.tcl\n', text)

    def test_builtin_hooks_are_composed_and_frozen(self):
        with tempfile.TemporaryDirectory() as tmp:
            work, config = fixture(Path(tmp))
            folder = work/'implementation'
            folder.mkdir()
            inputs = work/'input'
            (inputs/'custom.tcl').write_text('puts hello')
            config.update(PRE_GLOBAL_ROUTE_TCL='custom.tcl', GRT_DESIGN_REPAIR_MAX_CAP_PCT=20,
                          PRE_CTS_TCL='custom.tcl', CTS_REPAIR_MAX_BUFFER_PERCENT=20)
            result = config_text(config, inputs, folder=folder)
            for key in ('PRE_GLOBAL_ROUTE_TCL', 'PRE_CTS_TCL'):
                f = folder/('combined_'+key+'.tcl')
                self.assertIn('/work/implementation/'+f.name,result)
                self.assertEqual(f.read_text().splitlines()[-1],'source /input/custom.tcl')
                self.assertEqual(len(f.read_text().splitlines()),2)
            f.write_text('changed')
            with self.assertRaisesRegex(ValueError, 'Frozen'):
                config_text(config, inputs, folder=folder)


class SimulationPolicy(unittest.TestCase):
    def test_auto_and_explicit_modes(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/'data.v'
            path.touch()
            self.assertFalse(workload_sim.prefer_verilator('gate',[path],[]))
            with path.open('wb') as f:
                f.truncate(17*1024**2)
            self.assertTrue(workload_sim.prefer_verilator('gate',[path],[]))
        options = workload_sim.options
        self.assertEqual(options({'simulation':{'four_state':True}},'rtl')[:2],('iverilog',False))
        self.assertEqual(options({'simulation':{'gate':'verilator'}},'gate')[:2],('verilator',False))
        with self.assertRaises(ValueError):
            options({'simulation':{'power':'verilator','four_state':True}},'rtl')

    def test_only_compilation_or_stall_allows_fallback(self):
        for reason in ('compile','stall','assertion','failed','missing_pass','false_prefix','mixed','stalled_failure','explicit'):
            with self.subTest(reason=reason), tempfile.TemporaryDirectory() as tmp:
                out = Path(tmp)
                runtime = out/'workload'
                runtime.mkdir()
                (out/'tb.sv').touch()
                switched = []
                def execute(args, cwd, log, stall, timeout):
                    log.write_text('')
                    if log.name=='compile.log':
                        switched.append(args[0])
                        return int(reason in ('compile','explicit') and len(switched)==1)
                    if len(switched)==1:
                        if reason=='assertion':
                            log.write_text('FATAL: mismatch\nWORKLOAD_PASS\n')
                            return 1
                        if reason in ('failed','stalled_failure'):
                            log.write_text('WORKLOAD_FAIL\n')
                            return 'stall' if reason=='stalled_failure' else 0
                        if reason=='missing_pass':
                            return 0
                        if reason=='false_prefix':
                            log.write_text('WORKLOAD_PASSING\n')
                            return 0
                        if reason=='mixed':
                            log.write_text('WORKLOAD_PASS: done\nWORKLOAD_FAIL: mismatch\n')
                            return 0
                        if reason=='stall':
                            return 'stall'
                    log.write_text('WORKLOAD_PASS: checks complete\n' if reason=='compile' else 'WORKLOAD_PASS\n')
                    (cwd/'power.vcd').write_text('wave')
                    return 0
                mode = {'simulation':{'power':'iverilog'}} if reason=='explicit' else {}
                with patch('workload_sim.execute',side_effect=execute), patch('workload_sim.supports',return_value=True), \
                        patch('workload_sim.shutil.which',return_value='available'):
                    args = (runtime,out,'gate','tb/dut',1,[],[],str(out/'tb.sv'),mode,300)
                    if reason in ('compile','stall'):
                        self.assertEqual(workload_sim.run(*args)['tool'],'verilator')
                        self.assertEqual(switched,['iverilog','verilator'])
                    else:
                        with self.assertRaises(ValueError):
                            workload_sim.run(*args)
                        self.assertEqual(switched,['iverilog'])


class WellReview(unittest.TestCase):
    def test_only_confirmed_artifacts_can_be_cleared(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            xml = ('<report-database><description>FreePDK45 DRC runset</description>'
                   '<generator/><top-cell>top</top-cell><categories>{}</categories><items>{}</items></report-database>')
            category = '<category><name>{}</name></category>'
            item = "<item><cell>top</cell><category>'{}'</category><values><value>edge-pair</value></values></item>"
            native = folder/'drc.lyrdb'
            names = ['METAL','WELL.4']
            native.write_text(xml.format(''.join(map(category.format,names)),''.join(map(item.format,names))))
            original = sha(native)
            script = folder/'well-unsplit.drc'
            script.write_text('test')
            report = folder/'well-unsplit.lyrdb'
            geo = folder/'well-geometry.json'
            def review(width=0, markers='', digest='good'):
                report.write_text(xml.format(category.format('WELL.4'),markers))
                save(geo,dict(top='top',limit_nm=200,dbu_um=0.001,merged_polygons=1,
                              layer_counts={'2':1,'3':1},separation=0,width=width))
                save(folder/'well-review.json',dict(top='top',gds_sha256=digest,source_deck_sha256='locked',
                     script_sha256=sha(script),report_sha256=sha(report),geometry_sha256=sha(geo)))
                return well_review_result(folder,'top','good','locked')
            with self.assertRaisesRegex(ValueError,'coverage'):
                review()
            with patch('parallel_drc.FREEPDK45_CATEGORIES_SHA256',hashlib.sha256(b'METAL\nWELL.4').hexdigest()):
                with self.assertRaisesRegex(ValueError,'identity'):
                    review(digest='different')
                for case in (dict(width=1),dict(markers=item.format('WELL.4'))):
                    counts,result = review(**case)
                    self.assertEqual(result['status'],'FAIL')
                    self.assertEqual(sum(counts.values()),2)
                counts,result = review()
                self.assertEqual(result['status'],'PASS_VERIFIED')
                self.assertEqual(counts,{"'METAL'":1})
                self.assertEqual(sha(native),original)
                self.assertEqual(len(ET.parse(folder/'drc-reviewed.lyrdb').findall('items/item')),1)
