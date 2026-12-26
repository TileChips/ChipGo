import gzip
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from analysis.design_graph import extract, publish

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
