"""KLayout reads and validates the submitted stream file before DRC."""
import json
import pya

layout = pya.Layout()
layout.read(str(in_gds))
tops = [cell.name for cell in layout.top_cells()]
if tops != [str(expected_top)]:
    raise RuntimeError('Unexpected layout top cells: ' + ', '.join(tops))
cell = layout.cell(str(expected_top))
bounds = cell.bbox()
if bounds.empty():
    raise RuntimeError('Final GDS top has no geometry')
with open(str(receipt), 'w', encoding='utf-8') as stream:
    json.dump({'top':cell.name,'dbu_um':layout.dbu,'cells':layout.cells(),
               'bbox_um':[bounds.left*layout.dbu,bounds.bottom*layout.dbu,
                          bounds.right*layout.dbu,bounds.top*layout.dbu]},stream)
