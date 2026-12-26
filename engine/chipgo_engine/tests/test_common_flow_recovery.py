import sys
import json
import unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from pin_geometry import inspect_rectangles
from routing_progress import iterations,stagnation
from repair_policy import validate_changes
from report_summary import summarize

class PhysicalRecovery(unittest.TestCase):
    def test_saved_physical_pin_failure_and_routing_plateau(self):
        folder=Path(__file__).parent/'fixtures'
        f=json.loads((folder/'crowded-pins.json').read_text())
        self.assertEqual(inspect_rectangles(f['pins'],f['rules'],f['die'])['violation_count'],950)
        rows=iterations((folder/'routing-plateau.txt').read_text())
        first=next(stagnation(rows[:i]) for i in range(len(rows)+1) if stagnation(rows[:i]))
        self.assertEqual(first['last']['iteration'],23)
        self.assertEqual(first['last']['elapsed_seconds'],940)

    def test_geometry_uses_actual_width_layer_direction_and_net(self):
        pins=[dict(name='a',net='a',layer='m3',box=[0,0,4000,600]),dict(name='b',net='b',layer='m3',box=[0,680,4000,1280])]
        rules={'m3':dict(spacing=300,pitch=680,direction='HORIZONTAL')}
        r=inspect_rectangles(pins,rules,[0,0,600000,600000]);self.assertEqual(r['violation_count'],1);self.assertEqual(r['safe_distance_dbu'],1360)
        pins[1]['box']=[0,1360,4000,1960];self.assertTrue(inspect_rectangles(pins,rules,[0,0,600000,600000])['passed'])
        pins[1].update(layer='m2',box=[0,680,4000,1280]);self.assertTrue(inspect_rectangles(pins,rules,[0,0,600000,600000])['passed'])
        pins[1].update(layer='m3',net='a');self.assertTrue(inspect_rectangles(pins,rules,[0,0,600000,600000])['passed'])
    def test_repair_schema_contains_geometry_and_keeps_core_inside_die(self):
        validate_changes({'DIE_AREA':'0 0 600 600','PLACE_DENSITY':.55},{'DIE_AREA':'0 0 600 600','CORE_AREA':'25 25 575 575'})
        with self.assertRaises(ValueError):validate_changes({'DIE_AREA':'0 0 100 100'},{'DIE_AREA':'0 0 100 100','CORE_AREA':'0 0 200 200'})
        with self.assertRaises(ValueError):validate_changes({'DIODE_CELL':'cell_without_pin'})
    def test_stagnation_requires_complete_rounds_time_and_same_category(self):
        rows=[dict(iteration=i,elapsed_seconds=i*61,violations=1900-i,dominant='Metal Spacing:met3') for i in range(11)]
        self.assertEqual(stagnation(rows)['failure_category'],'routing_stagnation')
        self.assertIsNone(stagnation(rows[:10]));rows[-1]['violations']=1500;self.assertIsNone(stagnation(rows))
        rows[-1]['violations']=1890;rows[4]['dominant']='Short:met1';self.assertIsNone(stagnation(rows))
        self.assertEqual(iterations('Start 3rd optimization iteration.\nNumber of violations = 20\n'),[])
    def test_actual_errors_survive_resource_statistics(self):
        r=summarize('[13:00:00] ERROR [GPL-0302] density too low\nEDA_CGROUP_EVIDENCE={"oom_kill":0,"childReturncode":1}')
        self.assertIn('placement_density_infeasible',r['failure_categories']);self.assertEqual(len(r['errors']),1)

if __name__=='__main__':unittest.main()
