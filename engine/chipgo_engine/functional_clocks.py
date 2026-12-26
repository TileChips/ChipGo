"""Idealize proven identity clock-buffer paths for zero-delay functional simulation.

This is a simulation view, never an implementation edit. Data connectivity,
gates/inverters, other clock roots, and the original STA/physical netlist remain
untouched. Removing pure buffer delta cycles avoids artificial CTS hold races.
"""
import re
from constraint_checks import NANGATE_CELLS, STORAGE_CELL_RE, is_known_cell_input


def clock_view(text, top, clock):
    if not isinstance(clock, str) or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_$]*', clock):
        return text, None
    masked = re.sub(r'//[^\n]*|/\*[\s\S]*?\*/|"(?:\\.|[^"\\])*"',
                    lambda m: ''.join('\n' if c == '\n' else ' ' for c in m[0]), text)
    modules = list(re.finditer(r'\bmodule\s+'+re.escape(top)+r'\s*\([^;]*\)\s*;(?P<body>.*?)\bendmodule\b', masked, re.S))
    if len(modules) != 1:
        return text, None
    module = modules[0]
    body = module['body']
    instance = re.compile(r'(?<![A-Za-z0-9_$])(\\?[A-Za-z_][A-Za-z0-9_$]*)\s+(\\\S+|[A-Za-z_][A-Za-z0-9_$]*)\s*\((.*?)\)\s*;', re.S)
    port = re.compile(r'\.(\w+)\s*\(\s*([^()]+?)\s*\)')
    instances = list(instance.finditer(body))
    drivers, edges = {}, {}
    for item in instances:
        pins = dict(port.findall(item[3]))
        for name, target in pins.items():
            if not is_known_cell_input(item[1], name):
                drivers[target] = drivers.get(target, 0) + 1
        if re.fullmatch(r'(?:CLKBUF_X[123]|BUF_X(?:1|2|4|8|16|32))', item[1]) and set(pins) == {'A','Z'}:
            edges[pins['Z']] = (pins['A'], item[2])
    for assignment in re.finditer(r'\bassign\s+([^=;]+)=',body):
        target=assignment[1].strip()
        drivers[target]=drivers.get(target,0)+1
    changes, replacements, unresolved = [], [], []
    for item in instances:
        if item[1] not in NANGATE_CELLS or not STORAGE_CELL_RE.fullmatch(item[1]):
            continue
        for pin in port.finditer(item[3]):
            if pin[1] != 'CK':
                continue
            net, chain, seen = pin[2], [], set()
            while net in edges and drivers.get(net) == 1 and net not in seen:
                seen.add(net)
                net, cell = edges[net]
                chain.append(cell)
            if net != clock:
                unresolved.append(dict(instance=item[2], pin=pin[1], net=pin[2], boundary=net))
                continue
            if not chain:
                continue
            start = module.start('body') + item.start(3) + pin.start()
            end = module.start('body') + item.start(3) + pin.end()
            replacements.append((start, end, '.'+pin[1]+'('+clock+')'))
            changes.append(dict(instance=item[2], pin=pin[1], original_net=pin[2], root=clock, buffers=chain))
    if not changes:
        return text, None
    result = text
    for start, end, replacement in sorted(replacements, reverse=True):
        result = result[:start] + replacement + result[end:]
    return result, dict(schema=1, kind='ideal-identity-clock-distribution', clock=clock,
        changed_clock_pins=changes, unresolved_clocks=unresolved,
        scope='Zero-delay functional view only. Original clock tree remains in physical artifacts and STA; no data, inversion or clock-gating logic is changed.')
