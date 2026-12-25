"""Find and verify a complete net correspondence before native KLayout LVS."""

from collections import Counter, defaultdict
import json
from pathlib import Path
import sys


def read_graph(path):
    names, devices = {}, {}
    ports, edges = defaultdict(list), defaultdict(list)
    for row in path.read_text(encoding='utf-8').splitlines():
        kind, *fields = row.split('\t')
        if kind == 'N':
            index, name = fields
            names[int(index)] = name
        elif kind == 'P':
            index, name = fields
            labels = name.upper().split(',')
            port = next((label for label in labels if label not in ('NWELL', 'PWELL')), labels[0])
            ports[int(index)].append(port)
        elif kind == 'M':
            model, length, width, *terminals = fields
            if len(terminals) != 4:
                raise ValueError('Expected a four-terminal MOS transistor')
            index = -1 - len(devices)
            # KLayout reports micrometers. Bin at the half-nanometer GDS grid.
            devices[index] = (model, round(float(length) * 2000), round(float(width) * 2000))
            for terminal, net in zip(('sd', 'g', 'sd', 'b'), map(int, terminals)):
                edges[net].append((terminal, index))
                edges[index].append((terminal, net))
        else:
            raise ValueError(f'Unknown graph record {kind!r}')
    if not ports or not names or not devices or set(ports) - names.keys() or edges.keys() - names.keys() - devices.keys():
        raise ValueError('Invalid or empty transistor graph')
    nodes = {net: ('net', tuple(sorted(ports[net]))) for net in names}
    return nodes | devices, edges, names


def refine(graphs):
    tags = {}

    def identify(signature):
        return tags.setdefault(signature, len(tags))

    labels = [{node: identify(seed) for node, seed in nodes.items()} for nodes, _, _ in graphs]
    while True:
        counts = [Counter(graph.values()) for graph in labels]
        if counts[0] != counts[1]:
            raise ValueError('Transistor types, dimensions, ports or connectivity differ')
        tags.clear()
        refined = [{node: identify((previous[node], tuple(sorted((pin, previous[peer])
                    for pin, peer in edges[node])))) for node in nodes}
                   for previous, (nodes, edges, _) in zip(labels, graphs)]
        if len(set(refined[0].values())) == len(counts[0]):
            return labels, counts[0]
        labels = refined


def components(graph, labels, seeds):
    nodes, edges, _ = graph
    unseen = set(nodes) - seeds.keys()
    groups = defaultdict(list)
    while unseen:
        group = {}
        pending = [unseen.pop()]
        for node in pending:
            boundary = tuple(sorted((pin, seeds[peer]) for pin, peer in edges[node] if peer in seeds))
            group[node] = (labels[node], boundary)
            for _, peer in edges[node]:
                if peer in unseen:
                    unseen.remove(peer)
                    pending.append(peer)
        internal = {node: defaultdict(Counter) for node in group}
        for node in group:
            for pin, peer in edges[node]:
                if peer in group:
                    internal[node][peer][pin] += 1
        groups[tuple(sorted(group.values()))].append((group, internal))
    return groups


def match_component(left, right):
    nodes, edges = left
    ref_nodes, ref_edges = right
    by_label = defaultdict(list)
    for node, label in ref_nodes.items():
        by_label[label].append(node)
    order = sorted(nodes, key=lambda node: (len(by_label[nodes[node]]), -len(edges[node])))
    mapping, used = {}, set()
    attempted = 0

    def search(offset):
        nonlocal attempted
        if offset == len(order):
            return True
        node = order[offset]
        for peer in by_label[nodes[node]]:
            if peer in used or len(edges[node]) != len(ref_edges[peer]):
                continue
            attempted += 1
            if attempted > 100_000:
                raise RuntimeError('Ambiguous component exceeds comparison budget')
            if any(edges[node].get(other) != ref_edges[peer].get(mapped) for other, mapped in mapping.items()):
                continue
            mapping[node] = peer
            used.add(peer)
            if search(offset + 1):
                return True
            used.remove(peer)
            del mapping[node]
        return False

    return mapping if search(0) else None


def compare(layout, reference):
    graphs = (layout, reference)
    labels, counts = refine(graphs)
    seeds = [{node: tag for node, tag in group.items() if counts[tag] == 1} for group in labels]
    inverse = {tag: node for node, tag in seeds[1].items()}
    mapping = {node: inverse[tag] for node, tag in seeds[0].items()}
    left, right = (components(graph, group, seed) for graph, group, seed in zip(graphs, labels, seeds))
    if left.keys() != right.keys() or any(len(group) != len(right[label]) for label, group in left.items()):
        raise ValueError('SRAM component partitions differ')
    for signature, group in left.items():
        options = right[signature]
        for component in group:
            for index, candidate in enumerate(options):
                match = match_component(component, candidate)
                if match is not None:
                    mapping.update(match)
                    options.pop(index)
                    break
            else:
                raise ValueError('SRAM component has no equivalent counterpart')

    nodes, edges, _ = layout
    ref_nodes, ref_edges, _ = reference
    if mapping.keys() != nodes.keys() or set(mapping.values()) != ref_nodes.keys():
        raise ValueError('Incomplete transistor or net correspondence')
    for node, peer in mapping.items():
        if nodes[node] != ref_nodes[peer] or Counter((pin, mapping[end]) for pin, end in edges[node]) != Counter(ref_edges[peer]):
            raise ValueError('Mapped transistor models, pins or connections differ')
    return mapping


def main(work):
    layout = read_graph(work / 'layout.tsv')
    reference = read_graph(work / 'reference.tsv')
    mapping = compare(layout, reference)
    nodes, _, names = layout
    _, _, ref_names = reference
    (work / 'net-map.tsv').write_text(''.join(f'{name}\t{ref_names[mapping[index]]}\n' for index, name in names.items()), encoding='utf-8')
    (work / 'topology.json').write_text(json.dumps(dict(
        transistors=len(nodes) - len(names), nets=len(names),
        pins=sum(len(nodes[index][1]) for index in names), dimension_grid_nm=0.5,
    )) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main(Path(sys.argv[1]))
