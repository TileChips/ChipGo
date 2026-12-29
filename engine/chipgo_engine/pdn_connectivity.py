"""Extract supply and macro evidence from the ORFS floorplan/final logs."""

import re


def power_diagnostic(log):
    """Group an underlying PSM warning and its fatal PSM-0069 as one failure."""
    log = log or ''
    codes = set(re.findall(r'\bPSM-(?:0043|0069)\b', log))
    if not codes and 'CHIPGO_PDN_CHECK_FAILED' not in log:
        return None

    nets = set()
    instances = set()
    macros = set()
    known_macros = set()
    for line in log.splitlines():
        if 'CHIPGO_PDN_CHECK_FAILED' in line:
            for net, shorts, names in re.findall(r'net=(\S+) code=\S+ shorts=(\d+) macros=([^\s|]*)', line):
                nets.add(net)
                if int(shorts):
                    codes.add('PSM-0043')
                macros.update(filter(None, names.split(',')))
        if 'PDN-0001' in line:
            match = re.search(r'Inserting grid: .+ - (\S+)', line)
            if match:
                known_macros.add(match[1])
        if not re.search(r'PSM-00(?:38|39|43|69)\b', line):
            continue
        supply = re.search(r'(?:shape on net|Check connectivity failed on) (\S+)', line)
        if supply:
            nets.add(supply[1].rstrip('.'))
        pin = re.search(r'(?:Unconnected instance|to terminal) (\S+)/([^/\s]+)', line)
        if pin:
            instances.add(pin[1])
        inst = re.search(r'to instance (\S+)', line)
        if inst:
            instances.add(inst[1])

    # Only claim a hard macro when PSM resolved it against OpenDB or PDN
    # explicitly named the instance as a grid target. Other hits can be cells.
    macros.update(instances & known_macros)
    code = ('PSM-0069' if 'PSM-0069' in codes else
            'PSM-0043' if 'PSM-0043' in codes else 'CHIPGO_PDN_CHECK_FAILED')
    return dict(code=code, codes=sorted(codes), nets=sorted(nets), macros=sorted(macros),
                instances=sorted(instances | macros), shorted='PSM-0043' in codes)
