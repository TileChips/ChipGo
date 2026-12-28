import gzip
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from analysis.design_graph import extract, mapped_cells, publish

DEF = """UNITS DISTANCE MICRONS 2000 ;
DIEAREA ( -10 -20 ) ( 500 700 ) ;
COMPONENTS 1 ;
- u NAND + PLACED ( 10 30 ) N ;
END COMPONENTS
PINS 1 ;
- clk + FIXED ( 20 50 ) N ;
END PINS
NETS 1 ;
- clk ( PIN clk ) ( u A )
 + ROUTED metal5 ( 20 50 ) ( * 70 ) ;
END NETS
"""


class TestDesignGraph(unittest.TestCase):
    def test_hierarchical_cells_and_incremental_data_delay(self):
        design = """COMPONENTS 3 ;
- a/u NAND + PLACED ( 0 0 ) N ;
- b/u NAND + PLACED ( 1 0 ) N ;
- u NAND + PLACED ( 2 0 ) N ;
END COMPONENTS
"""
        netlist = {'modules': {
            'top': {'cells': {'a': {'type': 'left'}, 'b': {'type': 'right'}}},
            'left': {'cells': {'u': {'type': 'NAND', 'attributes': {'src': 'logic.v:7'}}}},
            'right': {'cells': {'u': {'type': 'NAND', 'attributes': {'src': 'control.v:9'}}}},
        }}
        timing = """Startpoint: launch
Endpoint: capture
Path Type: max
 0.33 0.33 ^ tree/Z (BUF)
 0.01 0.34 ^ launch/CK (DFF)
 0.11 0.45 ^ launch/Q (DFF)
 0.03 0.48 ^ a/u/A (NAND)
 0.16 0.64 v a/u/Y (NAND)
 0.02 0.66 v capture/D (DFF)
 0.66 data arrival time
 0.02 0.80 ^ capture/CK (DFF)
 -0.1 slack (VIOLATED)
"""
        graph = extract(design.splitlines(), timing, netlist)
        self.assertCountEqual([(a,b) for a,b,k,*_ in graph['edges'] if k == 'mapped_to'], [
            ('rtl:logic.v:7', 'instance:a/u'), ('rtl:control.v:9', 'instance:b/u')
        ])
        points = graph['paths'][0]['dataPoints']
        self.assertEqual(points[0], {'pin': 'launch/Q'})
        self.assertEqual([p['incrementNs'] for p in points[1:]], [.03, .16, .02])
        bad = extract(design.splitlines(), timing.replace('0.16 0.64','0.64'), netlist)
        self.assertNotIn('dataPoints', bad['paths'][0])

    def test_verilog_fallback_does_not_mix_leaf_names_across_modules(self):
        lines = ['module top;', '(* src = "top.v:1" *)', 'NAND u (', 'endmodule',
                 'module nested;', '(* src = "child.v:99" *)', 'NAND u (', 'endmodule']
        self.assertEqual(mapped_cells(lines), {})
        self.assertEqual(mapped_cells(lines, 'unknown'), {})
        cells = mapped_cells(lines, 'top')
        self.assertEqual(cells['u']['attributes']['src'], 'top.v:1')
        self.assertEqual(mapped_cells(['(* src = "first.v:1" *)', 'NAND u (', 'NAND u (']), {})

    def test_connectivity_and_provenance(self):
        yosys = {'modules': {'top': {'cells': {'u': {'attributes': {'src': 'top.v:2|top.v:3'}}}}}}
        g = extract(DEF.splitlines(), 'Startpoint: clk\nu/A (NAND)\n-0.1 slack (VIOLATED)', yosys)
        self.assertEqual(g['dbu'], 2000)
        self.assertEqual(g['origin'], [-10, -20])
        self.assertEqual(g['paths'][0]['pins'], ['u/A'])
        self.assertEqual(sum(e[2] == 'mapped_to' for e in g['edges']), 2)
        self.assertIn(['net:clk', 'pin:u/A', 'connects', 'DEF', 1], g['edges'])
        self.assertTrue(extract(DEF.splitlines(), limit=1)['truncated'])

    def test_projection_does_not_replace_a_sealed_graph(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp).resolve()
            source = work / 'input/runs/flow/final/def/top.def'
            source.parent.mkdir(parents=True)
            source.write_text(DEF)
            publish(work)
            source.write_text('')
            publish(work)
            with gzip.open(work / 'design-graph.json.gz') as report:
                self.assertEqual(json.load(report)['dbu'], 2000)
    def test_route_segments_and_signed_clock_terms(self):
        timing = """Clock clk
 0.24 source latency a/CK ^
 -0.26 target latency b/CK ^
 0.00 CRPR
 -----
 -0.02 setup skew
"""
        g = extract(DEF.splitlines(), timing)
        route = next(o for o in g['objects'] if o['kind'] == 'route')
        self.assertEqual(route['box'], [20, 50, 20, 70])
        self.assertEqual(g['routing']['net:clk']['length'], 20)
        self.assertEqual(g['clocks'][0]['skewNs'], -.02)
        self.assertEqual(g['clocks'][0]['targetTermNs'], -.26)

    def test_local_signoff_graph_does_not_depend_on_thumbnail_and_handles_real_formats(self):
        from engine import Engine
        from types import SimpleNamespace
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp).resolve()
            def put(relative, text):
                target = work / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(text)
            put('input/runs/flow/final/def/top.def', DEF.replace(' u ', r' u\[3\] '))
            put('implementation/results/p/top/base/1_synth.json', '{"statistics": {}}')
            put('implementation/results/p/top/base/1_2_yosys.v',
                '  (* src = "../../input/src.v:14.2" *)\n  NAND \\u[3]  (\n')
            put('implementation/reports/p/top/base/6_finish.rpt', """Startpoint: clk
Endpoint: u[3]
Path Type: min
0.4 data arrival time
0.0 clock clk (rise edge)
0.0 clock source latency
0.1 ^ tree/Z (BUF)
0.2 ^ u[3]/A (NAND)
0.01 slack (MET)
""")
            with patch('layout_preview.render_preview', side_effect=AssertionError('no eager preview')):
                Engine.publish_design_graph(SimpleNamespace(work=work), 'signoff')
            with gzip.open(work/'design-graph.json.gz') as f:
                g = json.load(f)
            self.assertTrue(g['sources']['rtl'])
            self.assertEqual(g['paths'][0]['check'], 'hold')
            self.assertEqual(g['clockPaths'][0]['pins'], ['tree/Z', 'u[3]/A'])
            self.assertIn(['rtl:../../input/src.v:14.2', 'instance:u[3]', 'mapped_to', 'Yosys src', 1], g['edges'])
            self.assertIn(['net:clk', 'pin:u[3]/A', 'connects', 'DEF', 1], g['edges'])

    def test_regular_route_receipt_carries_reported_overflow_only(self):
        from orfs_flow import route_diagnosis
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            log = work / 'route.log'
            log.write_text('[INFO GRT-0096] Final congestion report:\nTotal 100 90 90% 2 / 1 / 4\n')
            row = {'returncode': 0}
            route_diagnosis(work, row)
            self.assertEqual(row['final_congestion']['overflow_sum'], 4)
            log.write_text('missing report')
            route_diagnosis(work, row)
            self.assertIsNone(row['final_congestion'])
