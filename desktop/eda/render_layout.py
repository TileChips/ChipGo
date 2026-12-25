"""Optional KLayout preview of a real final GDS; not part of pass/fail grading."""
import json
import os
import re
import pya

view = pya.LayoutView()
view.load_layout(os.environ['DEMO_GDS'], 0)
view.load_layer_props(os.environ['DEMO_LYP'])
view.add_missing_layers()
view.set_config('background-color','#101820')
view.set_config('grid-visible','false')
view.set_config('text-visible','false')
metal_colors = (0x80bcf2,0x67c3b2,0xb1a7ea,0xe6b474)
for layer in view.each_layer():
    if re.search(r'well|implant|diffusion|active|poly|\b(?:nplus|pplus|nselect|pselect)\b',
                 layer.name, re.IGNORECASE):
        layer.visible = False
    elif metal := re.search(r'\b(?:met(?:al)?|m)\s*(\d+)\b', layer.name, re.IGNORECASE):
        color = metal_colors[(int(metal[1])-1) % len(metal_colors)]
        layer.frame_color = color
        layer.fill_color = color
        layer.dither_pattern = 0

cellview = view.active_cellview()
outline = json.loads(os.environ.get('DEMO_DIE','null'))
die = pya.DBox(*outline) if outline else cellview.cell.dbbox()
if die.empty() or die.width() <= 0 or die.height() <= 0:
    raise ValueError('The top cell has no drawable area')
# The temporary in-memory view retains top-level routes, without standard-cell labels.
cellview.cell.clear_insts()
view.max_hier()
units = max(die.width(), die.height()) / 1600
width, height = max(1, round(die.width() / units)), max(1, round(die.height() / units))
cx, cy = (die.left + die.right) / 2, (die.bottom + die.top) / 2
units = max(die.width() / width, die.height() / height)
target = pya.DBox(cx - width * units / 2, cy - height * units / 2,
                  cx + width * units / 2, cy + height * units / 2)
png = os.environ.get('DEMO_PNG', '/work/layout.png')
view.save_image_with_options(png, width, height, 1, 1, 1.0, target)
with open(png + '.json', 'w', encoding='utf-8') as meta:
    json.dump(dict(die_bbox_um=[die.left, die.bottom, die.right, die.top],
                   image_bbox_um=[target.left, target.bottom, target.right, target.top],
                   um_per_pixel=units, width=width, height=height, background='#101820',
                   bounds_source='def-die' if outline else 'top-cell'), meta)
