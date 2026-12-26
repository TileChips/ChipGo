"""Build a connected test top around unchanged, real SRAM masters."""
from collections import defaultdict
import json
from pathlib import Path

import pya


output = Path(root_dir)
layout = pya.Layout()
files = json.loads(Path(catalogue).read_text()) if 'catalogue' in globals() else [(macro_gds, macro_cdl)]
top = layout.create_cell('SRAM_AUDIT_TOP')
references = []
terminals = []
offset = 0
for number, (gds, cdl) in enumerate(files):
    source = pya.Layout()
    source.read(gds)
    if not number:
        layout.dbu = source.dbu
    if layout.dbu != source.dbu:
        raise ValueError('Fixture requires matching database units')
    macro = layout.create_cell(source.top_cell().name)
    macro.copy_tree(source.top_cell())
    netlist = pya.Netlist()
    netlist.read(cdl, pya.NetlistSpiceReader())
    circuit = netlist.top_circuit()
    if circuit.name.upper() != macro.name.upper():
        raise ValueError('Fixture SRAM GDS and CDL use different master names')
    ports = [pin.name() for pin in circuit.each_pin()]
    prefix = f'M{number}_' if len(files)>1 else ''
    top.insert(pya.CellInstArray(macro.cell_index(), pya.Trans(offset, 0)))
    sites = defaultdict(list)
    for index in layout.layer_indices():
        layer = layout.get_info(index).layer
        if layer in range(11, 30, 2):
            for shape in macro.shapes(index).each():
                if shape.is_text():
                    sites[shape.text.string.upper()].append((layer, shape.text.trans.disp))

    # Put parent-level metal and labels on existing macro pin conductors. A
    # wrapper with only an instance has no independently extracted top circuit.
    half = round(0.035 / layout.dbu)
    metals = {}
    for port in ports:
        for layer, point in sites[port.upper()]:
            index = layout.layer(layer, 0)
            if layer not in metals:
                metals[layer] = pya.Region(macro.begin_shapes_rec(index)).merged()
            pad = pya.Box(point.x-half, point.y-half, point.x+half, point.y+half)
            if (pya.Region(pad) - metals[layer]).is_empty():
                top.shapes(index).insert(pad.moved(offset, 0))
                top.shapes(layout.layer(layer, 1)).insert(pya.Text(prefix+port, pya.Trans(point.x+offset, point.y)))
                break
        else:
            raise ValueError(f'No conductive SRAM landing pad for {port}')

    signals = [prefix+port for port in ports]
    references.append([f'XMEM{number}', *signals, macro.name])
    terminals.extend(signals)
    offset += macro.bbox().width() + round(20/layout.dbu)

reference = Path(library if 'catalogue' in globals() else macro_cdl).read_text(encoding='utf-8').rstrip()
for filename in ('wrapper.cdl', 'swapped.cdl'):
    lines = [reference, f".SUBCKT {top.name} {' '.join(terminals)}",
             *(' '.join(row) for row in references), f'.ENDS {top.name}']
    (output/filename).write_text('\n'.join(lines)+'\n', encoding='utf-8')
    references[0][1], references[0][2] = references[0][2], references[0][1]
layout.write(str(output/'connected.gds'))

bounds = macro.bbox()
macro.shapes(layout.layer(11, 0)).insert(
    pya.Box(bounds.left-2*half, bounds.bottom-half, bounds.left-half, bounds.bottom))
layout.write(str(output/'tampered.gds'))
