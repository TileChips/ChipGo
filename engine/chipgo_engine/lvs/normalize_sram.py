"""Prepare independent flat layout and schematic views using pinned KLayout."""

import pya

layout = pya.Layout()
layout.read(source_gds)
top_cell = layout.cell(top)
if top_cell is None or top_cell not in layout.top_cells():
    raise ValueError(f'Missing top-level layout cell {top}')

flat = pya.Layout()
flat.dbu = layout.dbu
macro = flat.create_cell(top)
for layer in layout.layer_infos():
    source = layout.find_layer(layer)
    shapes = macro.shapes(flat.layer(layer))
    # Merge the same physical polygons so shared wells and diffusion are
    # extracted in macro context. Only boundary-cell text defines macro pins.
    shapes.insert(pya.Region(top_cell.begin_shapes_rec(source)).merged())
    for shape in top_cell.shapes(source).each():
        if shape.is_text():
            shapes.insert(shape.text)
options = pya.SaveLayoutOptions()
options.gds2_max_vertex_count = 4000  # Keep XY records within the signed GDS record length.
flat.write(target_gds, options)

reference = pya.Netlist()
reference.read(source_cdl, pya.NetlistSpiceReader())
if reference.top_circuit_count() != 1 or reference.top_circuit().name.upper() != top.upper():
    raise ValueError(f'Expected one reference top circuit named {top}')
reference.flatten()
writer = pya.NetlistSpiceWriter()
writer.use_net_names = True
reference.write(target_cdl, writer)
