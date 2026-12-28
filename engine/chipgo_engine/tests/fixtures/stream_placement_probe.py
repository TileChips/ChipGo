"""Check KLayout's DEF import of an unmapped marker and a physical via."""
from pathlib import Path
import pya


def read_vias(technology, *, physical):
    definition = Path(str(root_dir))/'probe.def'
    via = '''VIAS 1 ;
  - through
    + RECT metal7 ( -500 -500 ) ( 500 500 )
    + RECT via7 ( -300 -300 ) ( 300 300 )
    + RECT metal8 ( -500 -500 ) ( 500 500 ) ;
END VIAS''' if physical else ''
    definition.write_text(f'''VERSION 5.8 ;
DESIGN probe ;
UNITS DISTANCE MICRONS 2000 ;
DIEAREA ( 0 0 ) ( 30000 30000 ) ;
{via}
PINS 1 ;
  - VDD + NET VDD + DIRECTION INOUT + USE POWER + PORT
    + LAYER metal7 ( 0 0 ) ( 2000 2000 ) + FIXED ( 11000 12000 ) N ;
END PINS
BLOCKAGES 1 ;
  - PLACEMENT + SOFT RECT ( 1000 1000 ) ( 9000 9000 ) ;
END BLOCKAGES
SPECIALNETS 1 ;
  - VDD ( PIN VDD ) + USE POWER
    + ROUTED metal7 2000 ( 12000 13000 ) ( 19000 13000 ) {'through' if physical else ''} ;
END SPECIALNETS
END DESIGN
''')
    tech = pya.Technology()
    tech.load(str(technology))
    options = tech.load_layout_options
    options.lefdef_config.lef_files = [str(tech_lef)]
    layout = pya.Layout()
    layout.read(str(definition), options)
    # Measure the serialized geometry, independent of KLayout's in-memory layer names.
    stream = Path(str(root_dir))/'probe.gds'
    layout.write(str(stream))
    chip = pya.Layout()
    chip.read(str(stream))
    region = pya.Region(chip.top_cell().begin_shapes_rec(chip.layer(24, 0)))
    return [tuple(round(value * chip.dbu * 2000) for value in (box.left, box.bottom, box.right, box.top))
            for box in (shape.bbox() for shape in region.each())]


assert read_vias(source_tech, physical=False) == [(1000, 1000, 9000, 9000)]
assert read_vias(output_tech, physical=False) == []
assert read_vias(output_tech, physical=True) == [(18700, 12700, 19300, 13300)]
