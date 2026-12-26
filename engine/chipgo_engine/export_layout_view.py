"""Run in pinned OpenROAD. Export physical geometry in database units."""
import json
import os
import re
from collections import OrderedDict, defaultdict
from itertools import pairwise
from tempfile import TemporaryDirectory
import marshal
from pathlib import Path

import odb
from openroad import Design, Tech

CHUNK_SHAPES = 4096
LOD_SIZE = 64


def rect(box):
    return [box.xMin(), box.yMin(), box.xMax(), box.yMax()]


def read_design(file):
    tech = Tech()
    design = Design(tech)
    design.readDb(file)
    return tech, design, design.getBlock()


def congestion(file, block, detail=None):
    if not file:
        return None
    tech, design, routing = read_design(file)
    grid = routing.getGCellGrid()
    die = rect(routing.getDieArea())
    if not grid or die != rect(block.getDieArea()) or routing.getDbUnitsPerMicron() != block.getDbUnitsPerMicron():
        return None
    xs, ys = list(grid.getGridX()), list(grid.getGridY())
    if not xs or not ys or len(xs) * len(ys) > 1_000_000:
        return None
    xs.append(die[2])
    ys.append(die[3])
    layers = [layer for layer in tech.getTech().getLayers() if layer.getType() == 'ROUTING']
    stride_x = (len(xs) + 94) // 96 or 1
    stride_y = (len(ys) + 94) // 96 or 1
    values = {}
    for ix, (x1, x2) in enumerate(pairwise(xs)):
        if x2 <= x1:
            continue
        for iy, (y1, y2) in enumerate(pairwise(ys)):
            if y2 <= y1:
                continue
            ratios = []
            for layer in layers:
                capacity = grid.getCapacity(layer, ix, iy)
                if capacity > 0:
                    used = grid.getUsage(layer, ix, iy)
                    ratios.append(used / capacity)
                    # Keep a sentinel entry to mark omitted tiles in very large designs.
                    if detail is not None and len(detail) <= 250_000:
                        detail.append([layer.getName(), str(layer.getDirection()), x1, y1, x2, y2, capacity, used])
            if ratios:
                key = ix // stride_x, iy // stride_y
                values[key] = max(values.get(key, 0), max(ratios))
    return [[xs[x * stride_x], ys[y * stride_y],
             xs[min((x + 1) * stride_x, len(xs) - 1)], ys[min((y + 1) * stride_y, len(ys) - 1)],
             round(ratio, 4)] for (x, y), ratio in values.items()] or None


def congestion_overflow(file, units):
    if not file:
        return None
    cells = {}
    value = None
    capacity = re.compile(r'capacity:\d+\s+usage:\d+\s+congestion:(\d+)')
    bounds = re.compile(r'bbox\s*=\s*\(([-.\d]+),\s*([-.\d]+)\)\s*-\s*\(([-.\d]+),\s*([-.\d]+)\)')
    with open(file, encoding='utf-8', errors='replace') as stream:
        for line in stream:
            if line.startswith('violation type:'):
                value = None
            elif match := capacity.search(line):
                value = int(match[1])
            elif value and (match := bounds.search(line)):
                box = tuple(round(float(number) * units) for number in match.groups())
                if box[2] > box[0] and box[3] > box[1]:
                    cells[box] = max(cells.get(box, 0), value)
                value = None
    # Large failed routes can report millions of overflowing edges. Keep the
    # strongest spatial observations in the bounded viewer projection.
    return [[*box, value] for box, value in sorted(cells.items(), key=lambda row: -row[1])[:20_000]] or None


def geometry(block, writer):
    instances, layers, lod = [], {}, defaultdict(set)
    left, bottom, right, top = rect(block.getDieArea())
    dx, dy = max(1, (right-left)/LOD_SIZE), max(1, (top-bottom)/LOD_SIZE)
    iterator, path, fragment = odb.dbWirePathItr(), odb.dbWirePath(), odb.dbWirePathShape()

    def add(parts, layer, box):
        name = layer.getName()
        layer_index = layers.setdefault(name, len(layers))
        x = max(0, min(LOD_SIZE-1, int(((box[0]+box[2])/2-left)/dx)))
        y = max(0, min(LOD_SIZE-1, int(((box[1]+box[3])/2-bottom)/dy)))
        lod[layer_index].add((x,y))
        parts[layer_index].extend(box)

    def add_via(parts, via, location):
        if not via:
            return
        x, y = location
        for piece in via.getBoxes():
            add(parts, piece.getTechLayer(), [piece.xMin() + x, piece.yMin() + y,
                                             piece.xMax() + x, piece.yMax() + y])

    for inst in block.getInsts():
        if inst.isPlaced():
            master = inst.getMaster()
            filler = master.getType() == 'CORE_SPACER'
            instances.append([inst.getName(), *rect(inst.getBBox()), filler])
    for net in block.getNets():
        parts = defaultdict(list)
        wire = net.getWire()
        if wire:
            iterator.begin(wire)
            while iterator.getNextPath(path):
                while iterator.getNextShape(fragment):
                    shape = fragment.shape
                    if shape.isVia():
                        add_via(parts, shape.getVia() or shape.getTechVia(), shape.getViaXY())
                    elif shape.getTechLayer():
                        add(parts, shape.getTechLayer(), rect(shape))
        for special in net.getSWires():
            for box in special.getWires():
                if box.isVia():
                    add_via(parts, box.getBlockVia() or box.getTechVia(), box.getViaXY())
                elif box.getTechLayer():
                    add(parts, box.getTechLayer(), rect(box))
        for terminal in net.getBTerms():
            for pin in terminal.getBPins():
                for box in pin.getBoxes():
                    if box.getTechLayer():
                        add(parts, box.getTechLayer(), rect(box))
        writer.add(net.getName(), parts)
    tiles = [[layer, [round(value) for x,y in sorted(cells) for value in
                     (left+x*dx, bottom+y*dy, min(right,left+(x+1)*dx), min(top,bottom+(y+1)*dy))]]
             for layer,cells in lod.items()]
    return dict(instances=instances, layers=list(layers), lod=tiles)


def write_json(file, data):
    with file.open('w', encoding='utf-8') as output:
        json.dump(data, output, separators=(',', ':'), allow_nan=False)


def write_pages(directory, kind, rows):
    count = 0
    for start in range(0, len(rows), 4096):
        write_json(directory / f'{kind}-{count}.json', rows[start:start+4096])
        count += 1
    return count


class SpatialChunks:
    """Stage spatial buckets on local scratch disk, retaining only one net at a time."""
    def __init__(self, output, scratch, die):
        self.output, self.scratch, self.die = output, scratch, die
        self.chunks, self.names, self.streams = [], {}, OrderedDict()
        self.shapes = 0

    def publish(self, rows, count):
        bounds = [float('inf'), float('inf'), -float('inf'), -float('inf')]
        index = len(self.chunks)
        file = f'nets-{index}.json'
        for name, parts in rows:
            self.names[name].append(index)
            for _, boxes in parts:
                for k in (0, 1):
                    bounds[k] = min(bounds[k], min(boxes[k::4]))
                    bounds[k+2] = max(bounds[k+2], max(boxes[k+2::4]))
        write_json(self.output/file, rows)
        self.chunks.append(dict(file=file, bounds=bounds, shapes=count))
        self.shapes += count

    def add(self, name, parts):
        self.names[name] = []
        large = sum(len(boxes) for boxes in parts.values()) >= CHUNK_SHAPES*4
        bins = 8 if large else 32
        left, bottom, right, top = self.die
        sx, sy = bins/(2*max(1,right-left)), bins/(2*max(1,top-bottom))
        buckets = {}
        for layer, boxes in parts.items():
            for i in range(0,len(boxes),4):
                x1,y1,x2,y2 = boxes[i:i+4]
                x = max(0,min(bins-1,int((x1+x2-2*left)*sx)))
                y = max(0,min(bins-1,int((y1+y2-2*bottom)*sy)))
                tile = x+y*bins
                if tile not in buckets:
                    buckets[tile] = defaultdict(list)
                buckets[tile][layer].extend((x1,y1,x2,y2))
        for tile, layers in buckets.items():
            rows = list(layers.items())
            if large:
                # Isolate high-fanout and supply nets so lookup never reads unrelated wires.
                page, count = [], 0
                for layer, boxes in rows:
                    start = 0
                    while start < len(boxes):
                        stop = min(len(boxes),start+4*(CHUNK_SHAPES-count))
                        page.append((layer,boxes[start:stop]))
                        count += (stop-start)//4
                        start = stop
                        if count == CHUNK_SHAPES:
                            self.publish([(name,page)],count)
                            page,count = [],0
                if page:
                    self.publish([(name,page)],count)
            else:
                if tile not in self.streams:
                    if len(self.streams) >= 96:
                        self.streams.popitem(last=False)[1].close()
                    self.streams[tile] = (self.scratch/str(tile)).open('ab')
                self.streams.move_to_end(tile)
                marshal.dump((name, rows),self.streams[tile])

    def finish(self):
        for stream in self.streams.values():
            stream.close()
        for file in sorted(self.scratch.iterdir()):
            rows, count = [], 0
            with file.open('rb') as stream:
                while stream.peek(1):
                    name, parts = marshal.load(stream)
                    size = sum(len(boxes)//4 for _,boxes in parts)
                    if rows and count+size > CHUNK_SHAPES:
                        self.publish(rows,count)
                        rows,count = [],0
                    rows.append((name,parts))
                    count += size
            if rows:
                self.publish(rows,count)
        return sorted((name,ids[0] if len(ids)==1 else ids or None)
                      for name,ids in self.names.items())


def main():
    print('LAYOUT_PROGRESS=read-odb', flush=True)
    tech, design, block = read_design(os.environ['LAYOUT_ODB'])
    print('LAYOUT_PROGRESS=export-geometry', flush=True)
    directory = Path(os.environ['LAYOUT_OUTPUT'])
    with TemporaryDirectory() as scratch:
        writer = SpatialChunks(directory,Path(scratch),rect(block.getDieArea()))
        shapes = geometry(block, writer)
        shapes.update(names=writer.finish(),chunks=writer.chunks,shapeCount=writer.shapes)
    data = dict(version=2, units=block.getDbUnitsPerMicron(),
                die=rect(block.getDieArea()), core=rect(block.getCoreArea()), **shapes)
    detail = []
    data['congestion'] = congestion(os.environ.get('LAYOUT_GRT_ODB'), block, detail)
    if detail:
        data['layerCongestionTruncated'] = len(detail) > 250_000
        data['layerCongestion'] = detail[:250_000]
    data['congestionKind'] = 'grid'
    if not data['congestion'] and os.environ.get('LAYOUT_GRT_VIEW'):
        cached = json.loads(Path(os.environ['LAYOUT_GRT_VIEW']).read_text(encoding='utf-8'))
        if cached['units'] == data['units'] and cached['die'] == data['die']:
            data['congestion'] = cached.get('congestion')
            for field in ('layerCongestion', 'layerCongestionTruncated'):
                if field in cached:
                    data[field] = cached[field]
            data['congestionKind'] = cached.get('congestionKind')
    if not data['congestion']:
        data['congestion'] = congestion_overflow(os.environ.get('LAYOUT_GRT_REPORT'), data['units'])
        data['congestionKind'] = 'overflow' if data['congestion'] else None
    print('LAYOUT_PROGRESS=write-pages', flush=True)
    data['instances'].sort(key=lambda row: row[0])
    data['instancePages'] = write_pages(directory, 'instances', data.pop('instances'))
    data['namePages'] = write_pages(directory, 'names', data.pop('names'))
    write_json(directory / 'summary.json', data)


main()
