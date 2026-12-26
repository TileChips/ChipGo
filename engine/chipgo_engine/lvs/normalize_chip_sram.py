"""Flatten checked SRAM masters in comparison copies of the chip GDS and CDL."""
import json
import re
import shutil
from pathlib import Path

import pya


def polygons(cell, index):
    if index is None:
        return pya.Region()
    # Stream merging can insert the same bitcell polygons once per library.
    # Union them in hierarchy before expanding hundreds of thousands of uses.
    store = pya.DeepShapeStore()
    flat = pya.Region()
    flat.insert(pya.Region(cell.begin_shapes_rec(index), store).merged())
    return flat.merged()


def labels(cell, index):
    return [] if index is None else [shape.text for shape in cell.shapes(index).each() if shape.is_text()]


def flatten_layout(layout, sram_master, macro_gds):
    standalone = pya.Layout()
    standalone.read(macro_gds)
    master, source = layout.cell(sram_master), standalone.cell(sram_master)
    if master is None or source is None or standalone.top_cells() != [source]:
        raise ValueError(f'Expected a placed macro with its standalone GDS: {sram_master}')
    if [cell.name for cell in layout.top_cells()] != [chip_top] or master == layout.top_cell():
        raise ValueError(f'Unexpected chip layout top: {chip_top}')
    scale = round(standalone.dbu / layout.dbu)
    if scale < 1 or abs(layout.dbu * scale - standalone.dbu) > 1e-12:
        raise ValueError('SRAM and chip database units do not convert exactly')
    units = pya.ICplxTrans(scale, 0, False, 0, 0)
    geometry, ports = {}, {}
    for layer in {str(layer): layer for layer in (*layout.layer_infos(), *standalone.layer_infos())}.values():
        dst, src = layout.find_layer(layer), standalone.find_layer(layer)
        actual = polygons(master, dst)
        text = labels(master, dst)
        expected = polygons(source, src).transformed(units)
        expected_text = [value.transformed(units) for value in labels(source, src)]
        if not (actual ^ expected).is_empty() or sorted(map(str, text)) != sorted(map(str, expected_text)):
            raise ValueError(f'Integrated SRAM geometry or port labels differ for {sram_master} on layer {layer}')
        if not actual.is_empty():
            geometry[dst] = actual
        if text:
            ports[dst] = text
    if not geometry or not ports:
        raise ValueError('Integrated SRAM has no checked geometry or port labels')

    master.prune_subcells(-1)
    for index in layout.layer_indices():
        master.shapes(index).clear()
        if index in geometry:
            master.shapes(index).insert(geometry[index])
        for text in ports.get(index, []):
            master.shapes(index).insert(text)
    layout.cleanup()
    if not master.is_leaf() or [cell.name for cell in layout.top_cells()] != [chip_top]:
        raise ValueError('Normalizing SRAM changed the chip top or left nested SRAM cells')
    return len(geometry)


BLOCKS = re.compile(r'(?ims)^\.subckt[ \t]+(\S+)[^\n]*\n.*?^\.ends\b[^\n]*(?:\n|$)')
HEADER = re.compile(r'(?im)^\.subckt[ \t]+\S+[ \t]*[^\n]*(?:\n[ \t]*\+[^\n]*)*')


def port_order(subcircuit):
    return HEADER.match(subcircuit)[0].upper().replace('+', ' ').split()[2:]


def flatten_cdl(masters):
    names = {name.upper() for name in masters}
    source = Path(macro_cdl).read_text(encoding='utf-8')
    blocks = list(BLOCKS.finditer(source))
    originals = {match[1].upper(): match[0] for match in blocks}
    if not names <= originals.keys() or len(originals) != len(blocks):
        raise ValueError('Expected a unique SRAM source CDL hierarchy')
    netlist = pya.Netlist()
    netlist.read(macro_cdl, pya.NetlistSpiceReader())
    if {c.name.upper() for c in netlist.top_circuits()} != names:
        raise ValueError('CDL hierarchy does not have the expected SRAM masters')
    netlist.flatten()
    writer = pya.NetlistSpiceWriter()
    writer.use_net_names = True
    netlist.write(flat_macro_cdl, writer)
    del netlist
    # A flat multi-bank library can exceed a GiB. Inspect headers without
    # retaining a second copy of every device, then stream the writer output.
    checked = set()
    with Path(flat_macro_cdl).open(encoding='utf-8') as stream:
        for line in stream:
            if line.upper().startswith('.SUBCKT '):
                name = line.split()[1].upper()
                header = [line]
                for continuation in stream:
                    if not continuation.lstrip().startswith('+'):
                        break
                    header.append(continuation)
                if name not in names or name in checked or (
                        port_order(originals[name]) != port_order(''.join(header))):
                    raise ValueError('Flattening changed the SRAM circuit name or terminal order')
                checked.add(name)
    if checked != names:
        raise ValueError('Missing flattened SRAM circuit')
    replaced = set()

    def replace(match):
        name = match[1].upper()
        if name not in originals:
            return match[0]
        if name in replaced or originals[name].upper().split() != match[0].upper().split():
            raise ValueError(f'Integrated CDL definition differs for {name}')
        replaced.add(name)
        return ''

    result = BLOCKS.sub(replace, Path(chip_cdl).read_text(encoding='utf-8'))
    if replaced != originals.keys():
        raise ValueError('Chip reference does not contain the full SRAM CDL hierarchy')
    removed = replaced - names
    statements = re.sub(r'\n[ \t]*\+[ \t]*', ' ', result)
    for line in statements.splitlines():
        if line.lstrip().upper().startswith('X') and removed.intersection(line.upper().split()[1:]):
            raise ValueError('A circuit outside the SRAM still references a removed subcircuit')
    with Path(normalized_cdl).open('wb') as target, Path(flat_macro_cdl).open('rb') as library:
        shutil.copyfileobj(library, target, 1024 * 1024)
        target.write(b'\n')
        target.write(result.encode('utf-8'))
    return len(replaced)


masters = json.loads(Path(catalogue).read_text(encoding='utf-8'))
layout = pya.Layout()
layout.read(chip_gds)
layers = {name: flatten_layout(layout, name, files['gds']) for name, files in masters.items()}
options = pya.SaveLayoutOptions()
options.gds2_max_vertex_count = 4000
layout.write(normalized_gds, options)
del layout
legacy = dict(macro=next(iter(layers)), sram_layers_with_identical_geometry=next(iter(layers.values()))) if len(layers)==1 else {}
Path(receipt).write_text(json.dumps(dict(
    identical_layers_by_master=layers, logical_sram_circuits_normalized=flatten_cdl(masters),
    sram_named_labels_identical=True, sram_terminal_order_unchanged=True, **legacy),
    indent=2)+'\n', encoding='utf-8')
