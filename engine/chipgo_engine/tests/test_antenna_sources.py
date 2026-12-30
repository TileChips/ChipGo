"""Synthetic LEF, DEF and KLayout fragments for measured source isolation."""
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import read, save, sha
from orfs_flow import METRICS_SCHEMA, config_text, freeze_stage_hooks
from physical_repair import antenna_ports, antenna_sources, measured_repairs, valid_repair
from test_verifier import fixture, signoff_fixture
from verify import audit


def marker(points, layer=3, cell='top'):
    return (f'<item><category>METAL{layer}_ANTENNA</category><cell>{cell}</cell>'
            f'<values><value>polygon: ({points})</value></values></item>')


class AntennaSources(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name)
        self.layout = self.work/'final.def'
        self.drc = self.work/'drc.lyrdb'
        self.inputs = self.work/'input'
        self.inputs.mkdir()
        self.lef = self.inputs/'memory.lef'
        self.lef.write_text('''MACRO block_cell
  CLASS BLOCK ;
  PIN result[2]
    DIRECTION OUTPUT ;
  END result[2]
  PIN data
    DIRECTION INPUT ;
  END data
  PIN supply
    DIRECTION OUTPUT ;
    USE POWER ;
  END supply
END block_cell
MACRO logic_cell
  CLASS CORE ;
  PIN result[2]
    DIRECTION OUTPUT ;
  END result[2]
END logic_cell
''')
        save(self.inputs/'config.json', {'ADDITIONAL_LEFS': ['dir::memory.lef']})
        save(self.work/'input-lock.json', {'memory.lef': sha(self.lef)})

    def write(self, pins, nets, markers):
        self.layout.write_text(
            'UNITS DISTANCE MICRONS 1000 ;\n'
            'COMPONENTS 2 ;\n'
            r'- top/u\[1\] block_cell + FIXED ( 0 0 ) S ;' '\n'
            '- gate logic_cell + PLACED ( 0 0 ) N ;\n'
            'END COMPONENTS\n'
            f'PINS {len(pins)} ;\n'
            + ''.join(f'- {pin} + NET {pin}\n + DIRECTION INPUT + USE SIGNAL ;\n' for pin in pins)
            + f'END PINS\nNETS {len(nets)} ;\n'
            + ''.join(f'- {net} ;\n' for net in nets)
            + 'END NETS\n')
        self.drc.write_text('<report-database><top-cell>top</top-cell><items>'
                            + ''.join(markers) + '</items></report-database>')
        return {'artifacts': {'def': {'path': self.layout.name, 'sha256': sha(self.layout)}},
                'layout_verification': {'violations': len(markers), 'report': self.drc.name,
                                        'report_sha256': sha(self.drc)}}

    def test_no_marker_or_port_limit_on_locked_geometry(self):
        n = 512
        pins = [f'bus[{i}]' for i in range(n)]
        nets = [f'net{i} ( PIN {pin} ) ( cell A{i} )\n ( fanout B{i} ) + USE SIGNAL\n'
                f' + ROUTED metal3 ( 0 {i*1000} ) ( 5000 * ) ( 7700 * )'
                for i, pin in enumerate(pins)]
        markers = [marker(f'6,{i-.1};7,{i-.1};7,{i+.1};6,{i+.1}') for i in range(n)]
        verdict = self.write(pins, nets, markers)
        config = {'DIE_AREA': '0 0 15 550', 'CORE_AREA': '1 1 14 549'}
        save(self.inputs/'config.json', config)
        changes = measured_repairs(self.work, verdict, 'top')
        self.assertEqual(verdict['antenna_sources'], dict(markers=n, attributed=n,
                                                         ports=sorted(pins), macro_outputs=[]))
        self.assertEqual(changes, {'ANTENNA_BUFFER_PORTS': sorted(pins)})
        self.assertTrue(valid_repair('ANTENNA_BUFFER_PORTS', sorted(pins)))
        self.assertEqual(antenna_ports(self.layout, self.drc), sorted(pins))

    def test_port_fanout_escaped_macro_and_stacked_via(self):
        nets = [
            'clock ( PIN clock ) ( cell C )\n ( other CK ) + USE CLOCK\n'
            ' + ROUTED metal3 TAPER ( 4000 1000 0 ) ( * 5000 )',
            r'out ( load A ) ( top/u\[1\] result[2] ) ( load2 B ) + USE SIGNAL'
            '\n + ROUTED metal3 ( 1000 7000 ) ( 3800 * ) NEW metal4 ( 3800 7000 ) via4_0',
        ]
        markers = [marker('3.9,1;4.1,1;4.1,5;3.9,5'),
                   marker('1,6.9;1,7.1;3.8,7.1;3.8,6.9'),
                   marker('3.7,6.9;3.9,6.9;3.9,7.1;3.7,7.1', 4)]
        verdict = self.write(['clock'], nets, markers)
        changes = measured_repairs(self.work, verdict, 'top')
        output = 'top/u[1]/result[2]'
        self.assertEqual(verdict['antenna_sources'], dict(markers=3, attributed=3, ports=['clock'],
                                                         macro_outputs=[output]))
        self.assertEqual(changes, {'ANTENNA_BUFFER_PORTS': ['clock'], 'ANTENNA_BUFFER_MACRO_OUTPUTS': [output]})
        freeze_stage_hooks(changes, self.work, False)
        self.assertEqual((self.work/'ANTENNA_REPAIR.tcl').read_text().splitlines(),
                         ['source /chipgo/port_antenna_repair.tcl', 'chipgo_buffer_port {clock}',
                          'chipgo_buffer_macro_output {'+output+'}', 'chipgo_finish_antenna_repair'])

    def test_isolation_waits_for_clock_tree_and_legalizes_once(self):
        work, config = fixture(self.work)
        for kind in ('PORTS', 'MACRO_OUTPUTS', 'MACRO_TIES'):
            with self.subTest(kind=kind):
                patch = {'ANTENNA_BUFFER_'+kind: ['*']}
                text = config_text({**config, **patch}, work/'input')
                self.assertIn('export POST_CTS_TCL = /work/implementation/ANTENNA_REPAIR.tcl\n', text)
                self.assertNotIn('export PRE_CTS_TCL', text)
                folder = self.work/kind
                folder.mkdir()
                freeze_stage_hooks(patch, folder, False)
                call = {'PORTS':'chipgo_buffer_port', 'MACRO_OUTPUTS':'chipgo_buffer_macro_output',
                        'MACRO_TIES':'chipgo_buffer_macro_tie'}[kind]
                self.assertEqual((folder/'ANTENNA_REPAIR.tcl').read_text().splitlines(),
                                 ['source /chipgo/port_antenna_repair.tcl', call+' {*}',
                                  'chipgo_finish_antenna_repair'])

    def test_verdict_persists_sources_but_still_rejects_klayout_violations(self):
        work, _, artifacts = signoff_fixture(self.work, {'nets': 0, 'pins': 0},
                                            {'max_fanout': 0, 'max_fanout_limit': 0}, METRICS_SCHEMA)
        self.write(['clk'], ['c ( PIN clk ) ( u CK ) ( v CK ) + ROUTED metal3 ( 0 100 ) ( 5000 * )',
                             r'q ( top/u\[1\] result[2] ) ( u A ) + ROUTED metal3 ( 0 300 ) ( 5000 * )'],
                   [marker('0,0;5,0;5,0.2;0,0.2'), marker('0,0.25;5,0.25;5,0.35;0,0.35')])
        config = work/'input/config.json'
        save(config, {**read(config), 'ADDITIONAL_LEFS': ['dir::memory.lef']})
        (work/'input/memory.lef').write_bytes(self.lef.read_bytes())
        lock = work/'input-lock.json'
        save(lock, {**read(lock), 'memory.lef': sha(self.lef), 'config.json': sha(config)})
        (work/artifacts['def']['path']).write_bytes(self.layout.read_bytes())
        evidence = work/'physical-evidence.json'
        receipt = read(evidence)
        receipt['artifacts']['def']['sha256'] = sha(self.layout)
        save(evidence, receipt)
        (work/'drc.lyrdb').write_bytes(self.drc.read_bytes())
        result = dict(violations=2, gds_sha256=artifacts['gds']['sha256'], stream={},
                      report='drc.lyrdb', report_sha256=sha(self.drc))
        with patch('verify.layout_verification', return_value=result):
            audit(work)
        verdict = read(work/'verdict.json')
        self.assertEqual(verdict['result_status'], 'FAIL')
        self.assertFalse(verdict['physical_pass'])
        self.assertIsNone(verdict['lvs_pass'])
        self.assertEqual(verdict['lvs_mode'], 'skipped_non_native')
        self.assertEqual(verdict['antenna_sources'], dict(markers=2, attributed=2, ports=['clk'],
                                                         macro_outputs=['top/u[1]/result[2]']))
        self.assertEqual(verdict['measured_repairs'], {'ANTENNA_BUFFER_PORTS': ['clk'],
                                                      'ANTENNA_BUFFER_MACRO_OUTPUTS': ['top/u[1]/result[2]']})

    def test_no_assumption_about_macro_pin_names_or_directions(self):
        connections = [r'top/u\[1\] data', r'top/u\[1\] supply', 'gate result[2]']
        for connection in connections:
            with self.subTest(connection=connection):
                verdict = self.write([], [f'n ( {connection} ) ( cell A ) + USE SIGNAL\n'
                                          ' + ROUTED metal3 ( 0 0 ) ( 6000 * )'],
                                     [marker('0,-0.1;6,-0.1;6,0.1;0,0.1')])
                self.assertEqual(measured_repairs(self.work, verdict, 'top'), {})
                self.assertEqual(verdict['antenna_sources']['attributed'], 0)

    def test_macro_ties_need_an_exclusive_constant_driver_and_known_macro_inputs(self):
        for cell, pin, extra, valid in [
            ('LOGIC1_X1', 'data', '', True), ('LOGIC0_X1', 'data', '', True),
            ('logic_cell', 'data', '', False), ('LOGIC1_X1', 'supply', '', False),
            ('LOGIC1_X1', 'result[2]', '', False), ('LOGIC1_X1', 'unknown', '', False),
            ('LOGIC1_X1', 'data', '( gate Z )', False), ('LOGIC1_X1', 'data', '( cell A )', False),
        ]:
            with self.subTest(cell=cell, pin=pin, extra=extra):
                verdict = self.write([], [rf'n ( top/u\[1\] {pin} ) ( gate Z ) {extra} '
                                          '+ ROUTED metal3 ( 0 100 ) ( 7000 * )'],
                                     [marker('0,0;7,0;7,0.3;0,0.3')])
                self.layout.write_text(self.layout.read_text().replace('gate logic_cell', 'gate '+cell+' + SOURCE TIMING'))
                verdict['artifacts']['def']['sha256'] = sha(self.layout)
                changes = measured_repairs(self.work, verdict, 'top')
                self.assertEqual(verdict['antenna_sources']['macro_outputs'], [])
                self.assertEqual(changes, {'ANTENNA_BUFFER_MACRO_TIES':['top/u[1]/data']} if valid else {})

    def test_macro_pad_needs_matching_measurements_and_a_route_on_the_same_net(self):
        self.lef.write_text(self.lef.read_text().replace('CLASS BLOCK ;', 'CLASS BLOCK ;\n  SIZE 10 BY 10 ;')
                            .replace('END data', 'PORT\n    LAYER metal5 ;\n    RECT 1 1 2 2 ;\n  END\n  END data'))
        # S orientation maps the pad to (8,8)-(9,9). Only the first two
        # markers share both the actual net measurements and physical evidence.
        values = '<value>[#ametal] float: 11</value><value>[#ratio] float: 400</value><value>[#agate] float: 0.0275</value>'
        items = [marker(poly).replace('</values>', values+'</values>') for poly in (
            '0,0;7,0;7,0.3;0,0.3', '8.1,8.1;8.3,8.1;8.3,8.3;8.1,8.3', '1,1;2,1;2,2;1,2')]
        items.append(items[1].replace('float: 400','float: 500'))
        self.write([], [r'n ( top/u\[1\] data ) ( gate Z ) + ROUTED metal3 ( 0 100 ) ( 7000 * )'], items)
        self.layout.write_text(self.layout.read_text().replace('gate logic_cell','gate LOGIC1_X1'))
        result = antenna_sources(self.layout, self.drc, [self.lef])
        self.assertEqual(result['attributed'], 2)
        self.assertEqual(result['corroborated_macro_markers'], 1)
        self.assertEqual(result['unattributed']['no_route_match'], 2)

    def test_duplicate_drivers_and_ambiguous_markers_never_trigger_a_repair(self):
        for nets in [
            ['n ( PIN a ) ( PIN b ) ( gate A ) + ROUTED metal3 ( 0 100 ) ( 7000 * )'],
            [r'n ( PIN a ) ( top/u\[1\] result[2] ) ( gate A ) + ROUTED metal3 ( 0 100 ) ( 7000 * )'],
            ['n ( PIN a ) ( gate A ) + ROUTED metal3 ( 0 100 ) ( 7000 * )',
             'other ( inst Z ) ( gate B ) + ROUTED metal3 ( 0 200 ) ( 7000 * )'],
            ['dangling ( PIN a ) + ROUTED metal3 ( 0 100 ) ( 7000 * )'],
        ]:
            with self.subTest(nets=nets):
                self.write(['a', 'b'], nets, [marker('0,0;7,0;7,0.3;0,0.3')])
                result = antenna_sources(self.layout, self.drc, [self.lef])
                self.assertEqual(result, dict(markers=1, attributed=0, ports=[], macro_outputs=[],
                                              unattributed=dict(no_route_match=0, ambiguous_or_unsupported=1)))

    def test_jog_excludes_route_inside_bounds_but_outside_polygon(self):
        nets = ['a ( PIN a ) ( cell A ) + ROUTED metal3 ( 0 100 ) ( 7000 * )',
                'b ( PIN b ) ( cell B ) + ROUTED metal3 ( 0 1100 ) ( 5000 * )']
        self.write(['a', 'b'], nets,
                   [marker('0,0;7,0;7,2;6,2;6,0.2;0,0.2'), marker('0,1;7,1;7,1.2;0,1.2', cell='child')])
        self.assertEqual(antenna_sources(self.layout, self.drc),
                         dict(markers=2, attributed=1, ports=['a'], macro_outputs=[],
                              unattributed=dict(no_route_match=1, ambiguous_or_unsupported=0)))

    def test_changed_def_report_or_macro_view_blocks_advice(self):
        for file in (self.drc, self.layout, self.lef):
            with self.subTest(file=file.name):
                verdict = self.write([], [r'n ( top/u\[1\] result[2] ) ( gate A )'
                                          ' + ROUTED metal3 ( 0 0 ) ( 5000 * )'],
                                     [marker('0,-0.1;5,-0.1;5,0.1;0,0.1')])
                self.assertTrue(measured_repairs(self.work, dict(verdict), 'top'))
                file.write_text(file.read_text()+'\n')
                self.assertEqual(measured_repairs(self.work, verdict, 'top'), {})
                self.assertNotIn('antenna_sources', verdict)

    def test_unbounded_lists_are_still_exact_and_safe_for_braced_tcl(self):
        for key, names in [('ANTENNA_BUFFER_PORTS', [f'a[{i}]' for i in range(64)]),
                           ('ANTENNA_BUFFER_MACRO_OUTPUTS', [f'top/m[1]/Q[{i}]' for i in range(64)])]:
            self.assertTrue(valid_repair(key, names))
            self.assertTrue(valid_repair(key, ['*']))
            for bad in [[], names[0], ['*', names[1]], [names[0]]*2, [None], [{}], ['a};exit;#']]:
                self.assertFalse(valid_repair(key, bad), bad)
        for bad in ['pin', 'inst/', '/Q', r'inst\[1\]/Q', 'inst/*', 'untrusted}/Q', 'm/Q[*]']:
            self.assertFalse(valid_repair('ANTENNA_BUFFER_MACRO_OUTPUTS', [bad]))

    @unittest.skipUnless(shutil.which('tclsh'), 'requires tclsh')
    def test_legalization_summarizes_dense_bus_displacement_but_still_checks_supplies(self):
        hook = Path(__file__).resolve().parents[1]/'port_antenna_repair.tcl'
        script = self.work/'legalize.tcl'
        script.write_text('''
source [lindex $argv 0]
namespace eval ord {proc dbu_to_microns {v} {expr {$v/1000.0}}}
proc global_connect {} {}
proc detailed_placement {} {}
proc check_placement {args} {}
proc src {op} {return {1 1000 1000}}
proc buf {op} {
  if {$op eq "getLocation"} {return [list $::x 1000]}
  if {$op eq "getName"} {return buffer}
  if {$op eq "getITerms" && $::broken} {return supply}
  return {}
}
proc supply {op} {return [dict get {getSigType POWER getNet NULL getName VDD} $op]}
set broken 0
foreach macro {0 1} {
  set ::chipgo_antenna::inserted [list [list buf pin {2 1} src $macro]]
  set x 3000
  chipgo_finish_antenna_repair
  set x 42000
  set ::chipgo_antenna::inserted [lrepeat 512 [lindex $::chipgo_antenna::inserted 0]]
  chipgo_finish_antenna_repair
}
set broken 1
if {![catch {chipgo_finish_antenna_repair} msg] || ![string match {*missing supply*VDD*} $msg]} {
  error "missed supply failure: $msg"
}
''')
        result = subprocess.run(['tclsh', script, hook], check=True, timeout=10, text=True, capture_output=True)
        warnings = [line for line in result.stdout.splitlines() if 'CHIPGO_ANTENNA_DISPLACEMENT' in line]
        self.assertEqual(len(warnings), 2)
        for line in warnings:
            self.assertIn('512 of 512', line)
            self.assertIn('pin moved 40.00 um', line)
            self.assertIn('41.00 um from source', line)

    def test_many_upsize_candidates_reach_library_validation(self):
        count = 129
        self.layout.write_text(''.join(f'- u{i} BUF_X1 + PLACED ( 0 0 ) N ;\n' for i in range(count))
                               + 'END COMPONENTS\n')
        report = self.work/'implementation/reports/nangate45/top/base/6_finish.rpt'
        report.parent.mkdir(parents=True)
        report.write_text('max capacitance\n' + ''.join(f'u{i}/Z 20 21 -1 (VIOLATED)\n' for i in range(count)))
        verdict = {'artifacts': {'def': {'path': self.layout.name, 'sha256': sha(self.layout)}},
                   'electrical_checks': {'max_cap': {'status': 'violations'}}}
        with patch('physical_repair.library_replacements', side_effect=lambda work, rows: rows):
            changes = measured_repairs(self.work, verdict, 'top')
        self.assertEqual(len(changes['ELECTRICAL_UPSIZE']), count)
        self.assertTrue(valid_repair('ELECTRICAL_UPSIZE', changes['ELECTRICAL_UPSIZE']))

    @unittest.skipUnless(shutil.which('tclsh'), 'requires tclsh')
    def test_tcl_rejects_ambiguous_drivers_and_only_the_selected_excluded_master(self):
        hook = Path(__file__).resolve().parents[1]/'port_antenna_repair.tcl'
        script = self.work/'terms.tcl'
        # Stop before OpenDB mutation. Mock only the net/terminal interface.
        script.write_text(r'''
source [lindex $argv 0]
namespace eval ord {proc get_db {} {error selected}}
proc driver {op} {return [dict get {getName source getNet net} $op]}
proc net {op} {return [dict get $::attrs $op]}
proc sink {op} {return $::io}
proc expect {macro pattern} {
  if {![catch {chipgo_antenna::isolate driver $macro 1} err] || ![string match $pattern $err]} {
    error "Expected $pattern, got $err"
  }
}
set attrs {isSpecial 0 getSigType SIGNAL getBTerms driver getITerms sink}
set ::env(DONT_USE_CELLS) {BUF_X4}
set io INPUT
expect 0 {*BUF_X4 excluded*}
dict set attrs getSigType CLOCK
expect 0 selected
set ::env(DONT_USE_CELLS) {CLKBUF_X3}
expect 0 {*CLKBUF_X3 excluded*}
dict set attrs getBTerms {}
dict set attrs getITerms {driver sink}
expect 1 selected
set io OUTPUT
expect 1 {*ambiguous driver*}
dict set attrs getITerms driver
chipgo_antenna::isolate driver 1 1
''')
        subprocess.run(['tclsh', script, hook], check=True, timeout=10)
