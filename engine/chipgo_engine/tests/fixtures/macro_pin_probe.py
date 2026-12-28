"""KLayout test geometry only. Pin rectangles have no embedded GDS labels."""
from pathlib import Path
import pya

root = Path(str(root_dir))
layout = pya.Layout()
top = layout.create_cell('TOP')
cell = layout.create_cell('unit')
top.insert(pya.CellInstArray(cell.cell_index(), pya.Trans()))
metal, labels = layout.layer(15, 0), layout.layer(15, 1)
for x in range(0, 2400, 400):
    cell.shapes(metal).insert(pya.Box(x, 0, x + 100, 200))
cell.write(str(root/'pins.gds'))
for case in ('connected', 'open', 'swapped', 'short', 'missing'):
    top.clear_shapes()
    for index, x in enumerate(range(0, 1600, 400)):
        bottom = 240 if case == 'open' and index == 0 else 200
        top.shapes(metal).insert(pya.Box(x, bottom, x + 100, 400))
        label = 1 - index if case == 'swapped' and index < 2 else index
        top.shapes(labels).insert(pya.Text('T' + str(label), pya.Trans(x + 50, 300)))
    if case == 'short':
        top.shapes(metal).insert(pya.Box(0, 300, 500, 360))
    if case == 'missing':
        cell.shapes(metal).clear()
    layout.write(str(root/(case + '.gds')))
