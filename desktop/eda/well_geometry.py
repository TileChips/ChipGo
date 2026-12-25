"""KLayout batch macro. Check the entire flattened FreePDK45 well union independently."""
import json
import math
import pya

layout = pya.Layout()
layout.read(in_gds)
top = layout.top_cell()
if top is None or top.name != expected_top:
    raise ValueError('Unexpected GDS top cell')
limit = round(0.2 / layout.dbu)
if limit <= 0 or not math.isclose(limit * layout.dbu, 0.2, abs_tol=1e-12, rel_tol=0):
    raise ValueError('Cannot represent the 200 nm limit exactly')
well = pya.Region()
counts = {}
for layer in (2, 3):
    shapes = pya.Region(top.begin_shapes_rec(layout.layer(layer, 0)))
    counts[str(layer)] = shapes.count()
    well += shapes
well.merge()
result = dict(top=top.name, layer_counts=counts, merged_polygons=well.count(),
              dbu_um=layout.dbu, limit_nm=200, separation=well.separation_check(well, limit).count(),
              width=well.width_check(limit).count())
with open(geometry_file, 'w') as output:
    json.dump(result, output)
