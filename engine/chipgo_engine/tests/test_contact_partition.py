"""Run the source and partitioned CONTACT.3 expressions on hierarchical geometry."""
from collections import Counter
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
import xml.etree.ElementTree as ET

from environment_support import LOCAL_IMAGE, docker_unavailable_reason
from parallel_drc import make_jobs


@unittest.skipIf(docker_unavailable_reason(), docker_unavailable_reason())
class ContactPartitionTests(unittest.TestCase):
    def test_contact_subtraction_has_empty_symmetric_difference(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            docker = ['docker','run','--rm','--network','none','-e','QT_QPA_PLATFORM=offscreen',
                      '-v',f'{folder}:/fixture','-w','/fixture','--entrypoint']
            deck = subprocess.check_output(docker+['cat',LOCAL_IMAGE,
                '/OpenROAD-flow-scripts/flow/platforms/nangate45/drc/FreePDK45.lydrc'])
            def expression(script):
                return re.search(r'^(.+)\.output\("CONTACT\.3",',script,re.M)[1]
            original = expression(ET.fromstring(deck).findtext('text'))
            optimized = expression(make_jobs(deck,17)['contact3'][0])
            (folder/'design.py').write_text('''import pya
l = pya.Layout()
l.dbu = 0.001
top = l.create_cell("top")
sub = l.create_cell("sub")
for x in [0,140,240]:
    sub.shapes(l.layer(10,0)).insert(pya.Box(x,0,x+100,100))
sub.shapes(l.layer(1,0)).insert(pya.Box(0,0,45,100))
sub.shapes(l.layer(9,0)).insert(pya.Box(45,0,100,100))
top.shapes(l.layer(11,0)).insert(pya.Box(270,0,300,100))
for x in [0,500]:
    top.insert(pya.CellInstArray(sub.cell_index(),pya.Trans(x,0)))
l.write("/fixture/test.gds")
''')
            script = ['source("/fixture/test.gds")','report("comparison","/fixture/check.lyrdb")','deep',
                      'cont = polygons(10,0)','active = polygons(1,0)','poly = polygons(9,0)',
                      'metal1 = polygons(11,0)','a = '+original,'b = '+optimized,
                      'a.output("original")','b.output("optimized")','(a ^ b).output("difference")']
            (folder/'test.drc').write_text('\n'.join(script))
            for file in ['design.py','test.drc']:
                subprocess.run(docker+['klayout',LOCAL_IMAGE,'-b','-r','/fixture/'+file],
                               check=True,timeout=60,capture_output=True)
            counts = Counter(item.findtext('category').strip("'") for item in
                             ET.parse(folder/'check.lyrdb').findall('items/item'))
            self.assertGreater(counts['original'],0)
            self.assertEqual(counts['original'],counts['optimized'])
            self.assertEqual(counts['difference'],0)
