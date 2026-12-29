"""Nangate45 admission and independent evidence regressions."""
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from common import IMAGE, ORFS_PLATFORMS, PINS, TECHNOLOGY, read, save, sha
from orfs_adapter import OrfsAdapter
from orfs_flow import ARTIFACTS, METRICS_SCHEMA, clock_matches, config_text, lvs_mode, read_flow_metrics, grt_margin_commands, output_path, verified_inputs
from verify import audit, report_count
from repair_policy import validate_changes
from electrical import repair_observation
from physical_repair import measured_repairs


def fixture(root):
    work=root/'attempt-01'
    inputs=work/'input'
    config=dict(PDK='nangate45',STD_CELL_LIBRARY='NangateOpenCellLibrary',DESIGN_NAME='top',
                CLOCK_PORT='clk',CLOCK_PERIOD=10,VERILOG_FILES=['dir::top.v'],
                PNR_SDC_FILE='dir::timing.sdc',SIGNOFF_SDC_FILE='dir::timing.sdc')
    save(inputs/'config.json',config)
    save(inputs/'implementation-policy.json',{'verificationPolicy':'physical-signoff'})
    (inputs/'top.v').write_text('module top (clk); input clk; endmodule')
    (inputs/'timing.sdc').write_text('create_clock -name clk -period 10 [get_ports clk]\n')
    save(work/'input-lock.json',{p.name:sha(p) for p in inputs.iterdir()})
    save(root/'manifest.json',dict(image=IMAGE,pins=PINS,inputs={}))
    return work,config


def signoff_fixture(root, antenna_fields, fanout_fields, schema):
    work,config=fixture(root)
    results=output_path(work,config,'results')
    results.mkdir(parents=True)
    verilog='module top (clk);\ninput clk;\nendmodule\n'
    (results/'1_2_yosys.v').write_text(verilog)
    artifacts={}
    for kind,suffix in ARTIFACTS.items():
        file=results/('6_final'+suffix)
        payload={'nl':verilog,'sdc':'create_clock -name clk -period 10 [get_ports clk]\n'
                                  'set_propagated_clock [all_clocks]\n'}
        file.write_text(payload.get(kind,'fixture'))
        artifacts[kind]=dict(path=file.relative_to(work).as_posix(),sha256=sha(file))
    for stage in ('synthesis','floorplan','placement','route','extracted_sta','signoff'):
        save(work/f'{stage}-execution.json',{'returncode':0})
    logs=output_path(work,config,'logs')
    route_report=logs/'5_2_route.json'
    save(route_report,{'detailedroute__route__drc_errors':0,
                       **{'detailedroute__antenna__violating__'+key:value for key,value in antenna_fields.items()}})
    save(logs/'6_report.json',{'finish__timing__setup__ws':1,'finish__timing__hold__ws':.1,
                              'finish__timing__drv__max_slew':0,'finish__timing__drv__max_cap':0,
                              **{'finish__timing__drv__'+key:value for key,value in fanout_fields.items()}})
    flow=work/'input/runs/flow'
    if schema==METRICS_SCHEMA:
        lef=flow/'final/lef/top.lef'
        lef.parent.mkdir(parents=True)
        lef.write_text('fixture LEF')
        artifacts['lef']=dict(path=lef.relative_to(work).as_posix(),sha256=sha(lef),bytes=lef.stat().st_size)
        save(work/'lef-export.json',dict(schema=1,odb_sha256=artifacts['odb']['sha256'],artifact=artifacts['lef']))
        engine=SimpleNamespace(work=work,config=config,flow=flow,timeout=1)
        with patch('orfs_flow.publish_final',return_value=artifacts):
            OrfsAdapter.execute(engine,'signoff')
    else:
        metrics,raw=read_flow_metrics(work,config,final=True,schema=schema)
        save(flow/'final/metrics.json',metrics)
        save(work/'physical-evidence.json',dict(metrics_schema=schema,artifacts=artifacts,metrics_sha256=sha(raw)))
    return work,route_report,artifacts


class Nangate45Tests(unittest.TestCase):
    def test_builtin_signoff_capabilities(self):
        for pdk in ('nangate45', 'sky130hd', 'gf180'):
            capabilities = ORFS_PLATFORMS[pdk]['capabilities']
            self.assertIs(capabilities['nativeLvs'], pdk != 'nangate45')
            self.assertEqual(capabilities['antennaRepairMode'], 'buffer_isolation' if pdk == 'nangate45' else 'diode')

    def test_non_native_lvs_is_skipped_without_fabricating_a_match(self):
        for count, macro in ((0, {}), (4, {}), (0, dict(ADDITIONAL_LEFS=['m.lef'], ADDITIONAL_LIBS=['m.lib'],
                                                        ADDITIONAL_GDS=['m.gds'], LVS_MODE='macro_blackbox'))):
            with self.subTest(violations=count, macro=bool(macro)), tempfile.TemporaryDirectory() as folder:
                work, _, artifacts = signoff_fixture(Path(folder), {'nets':0,'pins':0},
                                                     {'max_fanout':0,'max_fanout_limit':0}, METRICS_SCHEMA)
                if macro:
                    config = work/'input/config.json'
                    save(config, {**read(config), **macro})
                    lock = work/'input-lock.json'
                    save(lock, {**read(lock), 'config.json':sha(config)})
                layout = dict(violations=count, gds_sha256=artifacts['gds']['sha256'], stream={})
                with patch('verify.layout_verification', return_value=layout), patch('verify.check_lvs') as compare:
                    result = audit(work)
                compare.assert_not_called()
                self.assertEqual(result, read(work/'verdict.json'))
                self.assertIs(result['physical_pass'], count == 0)
                self.assertIs(result['passed'], count == 0)
                self.assertEqual(result['result_status'], 'FAIL' if count else 'PASS')
                self.assertEqual(result['lvs_mode'], 'skipped_non_native')
                self.assertIsNone(result['lvs_pass'])
                self.assertIsNone(result['lvs_verification'])
                self.assertNotIn('design__lvs_error__count', result['physical_metrics'])
                self.assertEqual(result['verification_scope']['lvs'], 'skipped')
                self.assertEqual(result['verification_scope']['antenna_repair_mode'], 'buffer_isolation')
                self.assertNotIn('LVS', result['verification_scope']['layout_check'])
                self.assertEqual(result['lvs_diagnosis'], {'status':'skipped', 'reason':'skipped_non_native'})
                self.assertEqual(result['physical_checks']['lvs'], result['lvs_diagnosis'])
                self.assertNotIn('klayout_lvs', result['failed_physical'])

    def test_skipped_lvs_remains_explicit_when_publishing_summary_and_stage_metrics(self):
        from acceptance import publish_acceptance
        from project_stage_records import metrics_for
        with tempfile.TemporaryDirectory() as folder:
            work, _, artifacts = signoff_fixture(Path(folder), {'nets':0,'pins':0},
                                                 {'max_fanout':0,'max_fanout_limit':0}, METRICS_SCHEMA)
            layout = dict(violations=0, gds_sha256=artifacts['gds']['sha256'], stream={})
            with patch('verify.layout_verification', return_value=layout):
                result = audit(work)
            publish_acceptance(work.parent, work, {**result,'verifier_exit':0})
            summary = read(work.parent/'summary.json')
            self.assertTrue(summary['passed'])
            self.assertIsNone(summary['lvs_pass'])
            self.assertEqual(summary['lvs_mode'], 'skipped_non_native')
            metrics = metrics_for(work,'signoff','passed',['verdict.json'],{})
            lvs, = [row for row in metrics['metrics'] if row['key']=='klayout_lvs_match']
            self.assertEqual(lvs['status'], 'skipped')
            self.assertEqual(lvs['reason'], summary['lvs_mode'])
            self.assertIsNone(lvs['value'])

    def test_native_lvs_is_mandatory_unless_drc_already_rejected_the_layout(self):
        for pdk in ('sky130hd', 'gf180'):
            for count, match in ((0, True), (0, False), (0, None), (2, None)):
                with self.subTest(pdk=pdk, violations=count, match=match), tempfile.TemporaryDirectory() as folder:
                    work, _, artifacts = signoff_fixture(Path(folder), {'nets':0,'pins':0},
                                                         {'max_fanout':0,'max_fanout_limit':0}, METRICS_SCHEMA)
                    layout = dict(violations=count, gds_sha256=artifacts['gds']['sha256'], stream={})
                    comparison = dict(passed=match, failed_circuits=[] if match else ['top'],
                                      gds_sha256=artifacts['gds']['sha256'], odb_sha256=artifacts['odb']['sha256'])
                    with (patch('verify.TECHNOLOGY', ORFS_PLATFORMS[pdk]),
                          patch('verify.layout_verification', return_value=layout),
                          patch('verify.check_lvs', return_value=comparison) as compare):
                        if match is None:
                            compare.side_effect = RuntimeError('No LVS evidence')
                        result = audit(work)
                    self.assertEqual(compare.call_count, 0 if count else 1)
                    self.assertIs(result['passed'], match is True)
                    self.assertIs(result['physical_pass'], match is True)
                    self.assertIs(result['lvs_pass'], match)
                    self.assertEqual(result['lvs_mode'], 'skipped_drc_failed' if count else 'full')
                    self.assertEqual(result['verification_scope']['antenna_repair_mode'], 'diode')
                    if count:
                        self.assertEqual(result['failed_physical'], ['route_or_klayout_drc'])
                        self.assertEqual(result['problems'], [])
                    elif match is not True:
                        self.assertIn('klayout_lvs', result['failed_physical'])

    def test_macro_lvs_scope_is_frozen_and_cannot_discard_cdl(self):
        macro = dict(ADDITIONAL_LEFS=['macro.lef'], ADDITIONAL_GDS=['macro.gds'], ADDITIONAL_LIBS=['macro.lib'])
        full = dict(macro, ADDITIONAL_CDL=['macro.cdl'])
        self.assertEqual(lvs_mode({}), 'full')
        self.assertEqual(lvs_mode(macro), 'macro_blackbox')
        self.assertEqual(lvs_mode(dict(macro, LVS_MODE='macro_blackbox')), 'macro_blackbox')
        self.assertEqual(lvs_mode(full), 'full')
        self.assertEqual(lvs_mode(dict(full, LVS_MODE='full')), 'full')
        with self.assertRaisesRegex(ValueError, 'ADDITIONAL_CDL'):
            lvs_mode(dict(macro, LVS_MODE='full'))
        with self.assertRaisesRegex(ValueError, 'cannot discard'):
            lvs_mode(dict(full, LVS_MODE='macro_blackbox'))
        with self.assertRaisesRegex(ValueError, 'FROZEN_TASK_PARAMETER'):
            validate_changes({'LVS_MODE':'macro_blackbox'})
        with patch('orfs_flow.PLATFORM','sky130hd'):
            self.assertEqual(lvs_mode(macro), 'full')
            with self.assertRaisesRegex(ValueError, 'Nangate45'):
                lvs_mode(dict(macro, LVS_MODE='macro_blackbox'))
        with tempfile.TemporaryDirectory() as folder:
            work, config = fixture(Path(folder))
            root = work/'input'
            for values in macro.values():
                (root/values[0]).touch()
            with self.assertRaisesRegex(ValueError, 'LVS_MODE'):
                config_text(dict(config, LVS_MODE='skip'), root)
            with self.assertRaisesRegex(ValueError, 'requires ADDITIONAL_CDL'):
                config_text(dict(config, **macro, LVS_MODE='full'), root)
            with self.assertRaisesRegex(ValueError, 'missing: macro.cdl'):
                config_text(dict(config, **full), root)
            self.assertNotIn('LVS_MODE', config_text(dict(config, **macro, LVS_MODE='macro_blackbox'), root))

    def test_macro_blackbox_is_limited_when_comparison_is_enabled(self):
        with tempfile.TemporaryDirectory() as folder:
            work, _, artifacts = signoff_fixture(Path(folder), {'nets':0,'pins':0},
                                                  {'max_fanout':0,'max_fanout_limit':0}, METRICS_SCHEMA)
            file = work/'input/config.json'
            save(file, dict(read(file), ADDITIONAL_LEFS=['m.lef'], ADDITIONAL_LIBS=['m.lib'], ADDITIONAL_GDS=['m.gds']))
            lock = work/'input-lock.json'
            save(lock, {**read(lock), 'config.json':sha(file)})
            mode = 'macro_blackbox'
            comparison = dict(passed=True, failed_circuits=[], mode=mode, method=mode, macro_internals_verified=False,
                              gds_sha256=artifacts['gds']['sha256'], odb_sha256=artifacts['odb']['sha256'])
            with patch.dict(TECHNOLOGY['capabilities'], nativeLvs=True), patch('verify.layout_verification', return_value=dict(
                    violations=0, gds_sha256=artifacts['gds']['sha256'], stream={})), patch(
                    'verify.check_lvs', return_value=comparison):
                result = audit(work)
            self.assertTrue(result['lvs_pass'])
            self.assertEqual(result['result_status'], 'PASS_WITH_LIMITATIONS')
            self.assertEqual(result['lvs_mode'], mode)
            self.assertEqual(result['verification_scope']['lvs_mode'], mode)
            self.assertTrue(any('internals' in note for note in result['verification_scope']['limitations']))
            self.assertIs(read(work/'verdict.json')['lvs_verification']['macro_internals_verified'], False)

    def test_signoff_requires_antenna_and_fanout_evidence(self):
        clean_antenna={'nets':0,'pins':0}
        clean_fanout={'max_fanout':0,'max_fanout_limit':0}
        cases = [
            (METRICS_SCHEMA,clean_antenna,clean_fanout,'passed','not_applicable',[]),
            (METRICS_SCHEMA,{'nets':3,'pins':5},clean_fanout,'violations','not_applicable',['antenna']),
            (METRICS_SCHEMA,{},clean_fanout,'unverified','not_applicable',['antenna']),
            (METRICS_SCHEMA,{'nets':0},clean_fanout,'unverified','not_applicable',['antenna']),
            (METRICS_SCHEMA,{'nets':0,'pins':False},clean_fanout,'unverified','not_applicable',['antenna']),
            (METRICS_SCHEMA,{'pins':5},clean_fanout,'violations','not_applicable',['antenna']),
            (METRICS_SCHEMA,clean_antenna,{'max_fanout_limit':0},'passed','unverified',['electrical']),
            (METRICS_SCHEMA,clean_antenna,{**clean_fanout,'max_fanout':4},'passed','violations',['electrical']),
            (3,clean_antenna,clean_fanout,'passed','not_applicable',[]),
            (2,clean_antenna,{**clean_fanout,'max_fanout':4},'passed','violations',['electrical']),
            (2,clean_antenna,clean_fanout,'passed','not_applicable',[]),
            (1,{'nets':3,'pins':5},clean_fanout,'violations','not_applicable',['antenna']),
        ]
        for schema,antenna_fields,fanout_fields,antenna,fanout,failures in cases:
            with self.subTest(schema=schema,antenna=antenna_fields,fanout=fanout_fields):
                with tempfile.TemporaryDirectory() as folder:
                    work,route_report,artifacts=signoff_fixture(Path(folder),antenna_fields,fanout_fields,schema)
                    metrics_file=work/'input/runs/flow/final/metrics.json'
                    metrics_sha=sha(metrics_file)
                    with patch('verify.layout_verification',return_value=dict(
                        violations=0,gds_sha256=artifacts['gds']['sha256'],stream={})), patch(
                        'verify.check_lvs',return_value=dict(passed=True,failed_circuits=[],
                            gds_sha256=artifacts['gds']['sha256'],odb_sha256=artifacts['odb']['sha256'])):
                        result=audit(work)
                    self.assertEqual(result['problems'],[])
                    self.assertEqual(result['failed_physical'],failures)
                    self.assertEqual(result['passed'],not failures)
                    self.assertEqual(result['result_status'],'FAIL' if failures else 'PASS')
                    self.assertEqual(result['antenna_check']['status'],antenna)
                    self.assertEqual(result['electrical_checks']['max_fanout']['status'],fanout)
                    self.assertEqual(result['electrical_checks']['max_fanout']['count'],fanout_fields.get('max_fanout'))
                    receipt=read(work/'verification-01/physical-checks.json')['checks']['antenna']
                    self.assertEqual(receipt['evidence'],{route_report.relative_to(work).as_posix():sha(route_report)})
                    self.assertEqual(sha(metrics_file),metrics_sha)

    def test_signoff_rejects_changed_detailed_route_report(self):
        with tempfile.TemporaryDirectory() as folder:
            work,report,_=signoff_fixture(Path(folder),{'nets':0,'pins':0},
                                          {'max_fanout':0,'max_fanout_limit':0},METRICS_SCHEMA)
            save(report,{**read(report),'unexpected_change':1})
            with patch('verify.layout_verification') as tool:
                result=audit(work)
            self.assertFalse(result['passed'])
            self.assertIn('Detailed routing evidence changed',result['problems'])
            tool.assert_not_called()

    def test_capacitance_repair_uses_measured_same_family_driver(self):
        with tempfile.TemporaryDirectory() as folder:
            work, _ = fixture(Path(folder))
            layout = work/'final.def'
            layout.write_text(' - _22242_ AOI222_X1 + PLACED ( 0 0 ) N ;\n'
                              ' - load_driver NOR3_X2 + PLACED ( 0 0 ) N ;\n'
                              ' - unsupported NAND4_X2 + PLACED ( 0 0 ) N ;\n'
                              ' - at_maximum AOI22_X4 + PLACED ( 1 0 ) N ;\n'
                              'END COMPONENTS\n')
            report = work/'implementation/reports/nangate45/top/base/6_finish.rpt'
            report.parent.mkdir(parents=True)
            report.write_text('max capacitance\n'
                              '_22242_/ZN 13.01 14.14 -1.13 (VIOLATED)\n'
                              'load_driver/ZN 20 21 -1 (VIOLATED)\n'
                              'unsupported/ZN 20 21 -1 (VIOLATED)\n'
                              'at_maximum/ZN 40 41 -1 (VIOLATED)\n')
            verdict = {'artifacts': {'def': {'path': 'final.def', 'sha256': sha(layout)}},
                       'electrical_checks': {'max_cap': {'status': 'violations'}}}
            self.assertEqual(measured_repairs(work, verdict, 'top'), {})
            platform = work/'stage-toolchain/platforms/nangate45'
            cells = ['AOI222_X1', 'AOI222_X2', 'NOR3_X2', 'NOR3_X4', 'NAND4_X2']
            assets = dict(cellLef=''.join(f'MACRO {name}\nEND {name}\n' for name in cells),
                          liberty=''.join(f'cell ({name}) {{\n  pin (A) {{ direction : input; }}\n'
                                          '  pin (ZN) { direction : output; function : "!A"; }\n}\n'
                                          for name in cells))
            hashes = {}
            for key, contents in assets.items():
                name = TECHNOLOGY['files'][key]
                target = platform/name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(contents)
                hashes[name] = sha(target)
            with patch.dict(TECHNOLOGY['assetHashes'], hashes):
                repair = measured_repairs(work, verdict, 'top')
                with patch.dict(TECHNOLOGY, defaultExclusions=['NOR3_X4']):
                    filtered = measured_repairs(work, verdict, 'top')
                    self.assertEqual([r['instance'] for r in filtered['ELECTRICAL_UPSIZE']], ['_22242_'])
                    with self.assertRaisesRegex(ValueError, 'ELECTRICAL_UPSIZE'):
                        validate_changes(repair)
            self.assertEqual(repair, {'ELECTRICAL_UPSIZE': [
                {'instance': '_22242_', 'from': 'AOI222_X1', 'to': 'AOI222_X2'},
                {'instance': 'load_driver', 'from': 'NOR3_X2', 'to': 'NOR3_X4'}]})
            validate_changes(repair)
            with self.assertRaisesRegex(ValueError, 'ELECTRICAL_UPSIZE'):
                validate_changes(repair, {'ADDITIONAL_DONT_USE_CELLS':['NOR3_X4']})
            with self.assertRaisesRegex(ValueError, 'ELECTRICAL_UPSIZE'):
                validate_changes({'ELECTRICAL_UPSIZE': [
                    {'instance': '_22242_', 'from': 'AOI222_X1', 'to': 'AOI22_X2'}]})

    def test_repair_observation_reads_the_executed_global_route_commands(self):
        with tempfile.TemporaryDirectory() as folder:
            work, _ = fixture(Path(folder))
            log = work/'implementation/logs/nangate45/top/base/5_1_grt.log'
            log.parent.mkdir(parents=True)
            log.write_text('repair_design -verbose -cap_margin 50 -slew_margin 25\n')
            result = repair_observation(work)
            self.assertTrue(result['post_grt_design_repair']['executed'])
            self.assertIn('-cap_margin 50', result['post_grt_design_repair']['command'])
            self.assertFalse(result['post_grt_timing_repair']['executed'])

    def test_frozen_makefile_admits_native_parameters_and_rejects_injection_or_other_technology(self):
        with tempfile.TemporaryDirectory() as folder:
            work,config=fixture(Path(folder))
            self.assertIn('export PLATFORM = nangate45',config_text({**config,'PLACE_DENSITY':.55},work/'input'))
            self.assertIn('export GPL_TIMING_DRIVEN = 0\n', config_text({**config, 'GPL_TIMING_DRIVEN':0}, work/'input'))
            with self.assertRaises(ValueError):
                config_text({**config, 'GPL_TIMING_DRIVEN':2}, work/'input')
            for key in ('CELL_PAD_IN_SITES_GLOBAL_PLACEMENT', 'CELL_PAD_IN_SITES_DETAIL_PLACEMENT'):
                self.assertIn(f'export {key} = 8', config_text({**config, key:8}, work/'input'))
                for invalid in (-1, 1.5):
                    with self.assertRaises(ValueError):
                        config_text({**config, key:invalid}, work/'input')
            margin_config = {**config, 'GRT_DESIGN_REPAIR_MAX_CAP_PCT':60,
                             'GRT_DESIGN_REPAIR_MAX_SLEW_PCT':30}
            makefile = config_text(margin_config, work/'input')
            self.assertIn('export PRE_GLOBAL_ROUTE_TCL = /work/implementation/GLOBAL_ROUTE_RECOVERY.tcl', makefile)
            self.assertNotIn('export CAP_MARGIN', makefile)
            self.assertEqual(grt_margin_commands(margin_config),
                             ['set ::env(CAP_MARGIN) 60', 'set ::env(SLEW_MARGIN) 30'])
            with self.assertRaises(ValueError):
                config_text({**config, 'GRT_DESIGN_REPAIR_MAX_CAP_PCT':100}, work/'input')
            direct={**config,'VERILOG_FILES':['./top.v'],'PNR_SDC_FILE':'timing.sdc'}
            self.assertEqual(config_text(config,work/'input'),config_text(direct,work/'input'))
            self.assertIn('export PLACE_PINS_ARGS = -min_distance 1 -min_distance_in_tracks',
                          config_text({**config,'IO_PIN_MIN_DISTANCE_TRACKS':1},work/'input'))
            for patch_values in ({'PDK':'unsupported'},{'VERILOG_FILES':['dir::$(shell injected)']},
                                 {'PLACE_DENSITY':55},{'DIE_AREA':[0,0,10,10]}, {'RUN_DRC':False},
                                 {'SYNTH_SCRIPT':'project-script.tcl'},{'IO_PIN_MIN_DISTANCE_TRACKS':1.5},
                                 {'PLACE_PINS_ARGS':'-random'}):
                with self.subTest(patch_values=patch_values),self.assertRaises(ValueError):
                    config_text({**config,**patch_values},work/'input')

    def test_repair_freezes_clock_and_refuses_unverified_geometry(self):
        for patch_values in ({'CLOCK_PERIOD':40},{'PLACE_DENSITY':-.2},{'DIE_AREA':[0,0,20,20]}):
            with self.subTest(patch_values=patch_values),self.assertRaises(ValueError):
                validate_changes(patch_values,patch_values)
        validate_changes({'PLACE_DENSITY':.6})
        validate_changes({'IO_PIN_MIN_DISTANCE_TRACKS':1})
        with self.assertRaisesRegex(ValueError,'UNSUPPORTED_IMPLEMENTATION_PARAMETER'):
            validate_changes({'PLACE_PINS_ARGS':'-random'})

    def test_structured_floorplan_constraints_select_stage_hooks(self):
        with tempfile.TemporaryDirectory() as folder:
            work, config = fixture(Path(folder))
            macro = {'instance': r'bank\[0\]/sram', 'x_um': 20, 'y_um': 40, 'orientation': 'MX'}
            group = {'pins': ['data[0]', 'data[1]'], 'edge': 'bottom', 'start_um': 10, 'end_um': 30}
            changes = {'MACRO_PLACEMENTS': [macro], 'IO_PIN_GROUPS': [group]}
            validate_changes(changes)
            makefile = config_text({**config, **changes}, work/'input')
            for hook in ('PRE_MACRO_PLACE_TCL', 'POST_PDN_TCL', 'PRE_GLOBAL_PLACE_SKIP_IO_TCL',
                         'PRE_IO_PLACEMENT_TCL', 'POST_DETAIL_PLACE_TCL'):
                self.assertIn('export '+hook+' = /work/implementation/', makefile)
            self.assertEqual(config_text({**config, 'MACRO_PLACEMENTS': [], 'IO_PIN_GROUPS': []}, work/'input'),
                             config_text(config, work/'input'))
            for invalid in ({'MACRO_PLACEMENTS': [macro, macro]},
                            {'MACRO_PLACEMENTS': [{**macro, 'instance': 'bad;source script.tcl'}]},
                            {'MACRO_PLACEMENTS': [{**macro, 'orientation': 'R90'}]},
                            {'IO_PIN_GROUPS': [group, {**group, 'edge': 'right'}]},
                            {'IO_PIN_GROUPS': [{**group, 'end_um': 5}]}):
                with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                    validate_changes(invalid)
                with self.assertRaises(ValueError):
                    config_text({**config, **invalid}, work/'input')

    def test_hdl_frontend_is_optional_and_only_accepts_the_pinned_slang_frontend(self):
        with tempfile.TemporaryDirectory() as folder:
            work, config = fixture(Path(folder))
            self.assertNotIn('SYNTH_HDL_FRONTEND', config_text(config, work/'input'))
            slang = {**config, 'SYNTH_HDL_FRONTEND': 'slang'}
            self.assertIn('export SYNTH_HDL_FRONTEND = slang\n', config_text(slang, work/'input'))
            for invalid in ('verific', 'slang\nexport RUN_DRC = 0', None):
                with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, 'SYNTH_HDL_FRONTEND'):
                    config_text({**config, 'SYNTH_HDL_FRONTEND': invalid}, work/'input')

    def test_clock_check_rejects_changed_period_and_unrelated_port(self):
        with tempfile.TemporaryDirectory() as folder:
            work,config=fixture(Path(folder))
            sdc=work/'input/timing.sdc'
            self.assertTrue(clock_matches(sdc,config))
            self.assertFalse(clock_matches(sdc,{**config,'CLOCK_PERIOD':12}))
            self.assertFalse(clock_matches(sdc,{**config,'CLOCK_PORT':'reset'}))

    def test_macro_views_extend_the_platform_libraries(self):
        with tempfile.TemporaryDirectory() as folder:
            work, config = fixture(Path(folder))
            root = work/'input'
            for name in ('sram.lef', 'sram.lib', 'sram.gds', 'sram.cdl'):
                (root/name).touch()
            macro = {**config, 'ADDITIONAL_LEFS': ['dir::sram.lef'],
                     'ADDITIONAL_LIBS': ['sram.lib'], 'ADDITIONAL_GDS': ['sram.gds'],
                     'ADDITIONAL_CDL': ['sram.cdl'], 'SYNTH_HIERARCHICAL': 1}
            makefile = config_text(macro, root)
            self.assertIn('export ADDITIONAL_LEFS = /input/sram.lef\n', makefile)
            self.assertIn('export ADDITIONAL_LIBS = /input/sram.lib\n', makefile)
            self.assertIn('export ADDITIONAL_GDS = /input/sram.gds\n', makefile)
            self.assertIn('export GDS_ALLOW_EMPTY = \n', makefile)
            self.assertNotIn('GDS_ALLOW_EMPTY', config_text(config, root))
            self.assertRegex(makefile, r'export LIB_FILES = \S+\.lib /input/sram\.lib\n')
            self.assertIn('export SYNTH_HIERARCHICAL = 1\n', makefile)
            for invalid in ('sram.lib', ['sram.lef'], [17]):
                with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, 'ADDITIONAL_LIBS'):
                    config_text({**macro, 'ADDITIONAL_LIBS': invalid}, root)
            for invalid, message in (('../sram.lib', 'escapes'), ('missing.lib', 'missing')):
                with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, message):
                    config_text({**macro, 'ADDITIONAL_LIBS': [invalid]}, root)
            for field in ('ADDITIONAL_GDS', 'ADDITIONAL_CDL'):
                with self.subTest(field=field), self.assertRaisesRegex(ValueError, field):
                    config_text({**macro, field: ['sram.lib']}, root)

    def test_cell_exclusion_preserves_platform_defaults_and_rejects_make_syntax(self):
        with tempfile.TemporaryDirectory() as folder:
            work, config = fixture(Path(folder))
            self.assertNotIn('DONT_USE_CELLS', config_text(config, work/'input'))
            excluded = {**config, 'ADDITIONAL_DONT_USE_CELLS': ['OAI221_X4', 'AOI211_X1']}
            self.assertIn('override export DONT_USE_CELLS := TAPCELL_X1 FILLCELL_X1 AOI211_X1 OAI211_X1 OAI221_X4\n',
                          config_text(excluded, work/'input'))
            for invalid in ('OAI221_X4', ['OAI*'], ['$(shell x)'], ['INV_X1', 'INV_X1']):
                with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, 'ADDITIONAL_DONT_USE_CELLS'):
                    config_text({**config, 'ADDITIONAL_DONT_USE_CELLS': invalid}, work/'input')

    def test_missing_final_evidence_and_modified_rtl_never_reach_klayout(self):
        with tempfile.TemporaryDirectory() as folder:
            work,_=fixture(Path(folder))
            with patch('verify.layout_verification') as tool:
                result=audit(work)
                self.assertFalse(result['passed'])
                self.assertEqual(result['result_status'],'INCOMPLETE')
                tool.assert_not_called()
            (work/'input/top.v').write_text('changed')
            with self.assertRaisesRegex(ValueError,'Frozen input changed'):
                verified_inputs(work)
            self.assertFalse(audit(work)['passed'])

    def test_drc_database_counts_findings_and_rejects_wrong_top(self):
        with tempfile.TemporaryDirectory() as folder:
            p=Path(folder)/'drc.lyrdb'
            p.write_text('<report-database><description>FreePDK45 DRC runset</description>'
                         '<top-cell>top</top-cell><items><item><category>M1</category></item>'
                         '<item><category>M1</category></item></items></report-database>')
            self.assertEqual(report_count(p,'top'),(2,{'M1':2}))
            with self.assertRaisesRegex(ValueError,'different top'):
                report_count(p,'wrong')
            p.write_text('<report-database><description>FreePDK45 DRC runset</description>'
                         '<top-cell>top</top-cell></report-database>')
            with self.assertRaisesRegex(ValueError,'results section'):
                report_count(p,'top')
