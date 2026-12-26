import hashlib
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from parallel_drc import merge_reports


class DrcTagTests(unittest.TestCase):
    def test_tag_union_keeps_antenna_values_in_any_group_order(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            def group(name, tags, value):
                report = ET.fromstring('<report-database><description>FreePDK45 DRC runset</description>'
                                       '<generator/><top-cell>top</top-cell><tags/><categories/><cells/><items/></report-database>')
                for key, description in tags:
                    tag = ET.SubElement(report.find('tags'),'tag')
                    ET.SubElement(tag,'name').text = key
                    ET.SubElement(tag,'description').text = description
                category = ET.SubElement(report.find('categories'),'category')
                ET.SubElement(category,'name').text = name
                item = ET.SubElement(report.find('items'),'item')
                ET.SubElement(item,'cell').text = 'top'
                ET.SubElement(item,'category').text = name
                ET.SubElement(ET.SubElement(item,'values'),'value').text = value
                file = folder/(name+'.lyrdb')
                ET.ElementTree(report).write(file)
                return file

            active = group('ACTIVE', [], 'polygon: (0,0;0,1;1,1)')
            antenna = group('ANTENNA',[('ratio',''),('max_ratio','')],'[#ratio] float: 212.5')
            via = group('VIA',[('max_ratio','')],'[#max_ratio] float: 100')
            coverage = hashlib.sha256(b'ACTIVE\nANTENNA\nVIA').hexdigest()
            target = folder/'merged.lyrdb'
            with patch('parallel_drc.FREEPDK45_CATEGORIES_SHA256',coverage):
                for paths in ([active,antenna,via],[via,antenna,active]):
                    merge_reports(paths,target,top='top')
                    result = ET.parse(target)
                    self.assertCountEqual([n.text for n in result.findall('tags/tag/name')],['ratio','max_ratio'])
                    self.assertCountEqual([v.text for v in result.findall('items/item/values/value')],
                        ['polygon: (0,0;0,1;1,1)','[#ratio] float: 212.5','[#max_ratio] float: 100'])
                previous = target.read_bytes()
                group('VIA',[('max_ratio','incompatible meaning')],'[#max_ratio] float: 100')
                with self.assertRaisesRegex(ValueError,'Conflicting DRC tag definition: max_ratio'):
                    merge_reports([antenna,via,active],target,top='top')
                self.assertEqual(target.read_bytes(),previous)
