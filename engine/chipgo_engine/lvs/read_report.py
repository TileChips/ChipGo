"""Read comparison status from KLayout's LVS database inside KLayout."""
import json
from collections import Counter
import pya


def macro_evidence(xref, top, catalogue, failures):
    """Check terminal identity as well as topology, including unused bus bits."""
    with open(str(catalogue), encoding='utf-8') as stream:
        masters = json.load(stream)['masters']
    circuits = {pair.first().name: pair for pair in xref.each_circuit_pair() if pair.first()}
    instances = {name: [] for name in masters}
    if top in circuits:
        for pair in xref.each_subcircuit_pair(circuits[top]):
            left, right = pair.first(), pair.second()
            name = left.circuit_ref().name if left else None
            if (name in masters and right and right.circuit_ref().name == name.upper()
                    and str(pair.status()) == 'Match'):
                instances[name].append((left, right))
    evidence = {}
    for name, spec in masters.items():
        pair = circuits.get(name)
        expected = {pin.upper() for pin in spec['pins']}
        found = set()
        valid = len(instances[name]) == spec['instances']
        connected = 0
        if pair and pair.second() and pair.second().name == name.upper() and str(pair.status()) == 'Match':
            for pins in xref.each_pin_pair(pair):
                left, right = pins.first(), pins.second()
                if (not right or str(pins.status()) != 'Match' or right.name() in found
                        or (left and left.name().upper() != right.name())):
                    valid = False
                    continue
                found.add(right.name())
                for layout, schematic in instances[name]:
                    net = schematic.net_for_pin(right.id())
                    extracted = layout.net_for_pin(left.id()) if left else None
                    if extracted:
                        connected += 1
                        # pya returns a new Python wrapper for each underlying net.
                        mapped = xref.other_net_for(net) if net else None
                        if not mapped or mapped.cluster_id != extracted.cluster_id:
                            valid = False
                    elif right.name() in spec['supplies'] or (net and
                            (net.pin_count() or net.terminal_count() or net.subcircuit_pin_count() != 1)):
                        # Only an unused signal may have no external connection.
                        valid = False
        if not valid or found != expected or not connected:
            failures.append(dict(layout=name, reference=name.upper(), status='MacroInterfaceMismatch'))
        evidence[name] = dict(instances=spec['instances'], matched_instances=len(instances[name]),
                              pins=len(expected), connected_terminals=connected)
    return dict(mode='macro_blackbox', method='macro_blackbox', macro_masters=evidence,
                macro_internals_verified=False)


database = pya.LayoutVsSchematic()
database.read(str(lvs_report))
extraction_issues=[]
for entry in database.each_log_entry():
    severity=str(entry.severity)
    category=str(entry.category_name)
    if severity=='Error' or category in ('must-connect','soft-connect'):
        extraction_issues.append(dict(severity=severity,category=category,
                                      cell=str(entry.cell_name),net=str(entry.net_name),
                                      message=str(entry.message)))
cross_reference = database.xref()
matched = []
failed = []
top_pins = 0
unmatched_ports = []
warnings = 0
for pair in cross_reference.each_circuit_pair():
    left, right = pair.first(), pair.second()
    layout_name = left.name if left else None
    reference_name = right.name if right else None
    status = str(pair.status())
    if status != 'Match' or not layout_name or not reference_name:
        failed.append(dict(layout=layout_name, reference=reference_name, status=status))
        continue
    nets = list(cross_reference.each_net_pair(pair))
    net_statuses = Counter(str(net.status()) for net in nets)
    warnings += net_statuses['MatchWithWarning']
    if layout_name == str(expected_top) and reference_name.upper() == str(expected_top).upper():
        pins = list(cross_reference.each_pin_pair(pair))
        top_pins = len(pins)
        if not pins or any(str(pin.status()) != 'Match' for pin in pins):
            failed.append(dict(layout=layout_name, reference=reference_name, status='UnmatchedTopPins'))
            continue
        # Topology alone can match an electrically correct but unlabelled port.
        labels_by_reference = {net.second().name: net.first().name.upper().split(',')
                               for net in nets if net.first() and net.second() and str(net.status())=='Match'}
        for pin in right.each_pin():
            reference_net = right.net_for_pin(pin.id())
            labels = labels_by_reference.get(reference_net.name,[]) if reference_net else []
            if pin.name().upper() not in labels:
                unmatched_ports.append(pin.name())
        if unmatched_ports:
            failed.append(dict(layout=layout_name, reference=reference_name, status='UnmatchedPortLabels'))
            continue
    matched.append(layout_name)

top_matched = str(expected_top) in matched and top_pins > 0
scope = macro_evidence(cross_reference, str(expected_top), macro_catalogue, failed) if 'macro_catalogue' in globals() else {}
well_tie_evidence=None
if 'input_gds' in globals():
    layout=pya.Layout()
    layout.read(str(input_gds))
    rows=[]
    for cell in layout.each_cell():
        def region(layer):
            return pya.Region(cell.shapes(layout.layer(layer,0)))
        active=region(1)
        if active.is_empty():
            continue
        contact=region(10)
        nplus,pplus,poly=region(4),region(5),region(9)
        tap_active=active-nplus-pplus-poly if cell.name=='TAPCELL_X1' else pya.Region()
        ntie=(active & region(3) & nplus) | (tap_active & region(3))
        ptie=(active & region(2) & pplus) | (tap_active & region(2))
        rows.append(dict(cell=cell.name,ntie_contacts=(ntie & contact).count(),
                         ptie_contacts=(ptie & contact).count(),
                         unimplanted_tap_model=cell.name=='TAPCELL_X1'))
    n=sum(row['ntie_contacts'] for row in rows)
    p=sum(row['ptie_contacts'] for row in rows)
    well_tie_evidence=dict(scope='Local shapes counted once per master, not instances. Counts do not prove physical connectivity; LVS checks the instantiated well and metal networks.',
                           model='nangate45-local-wells-tapcell-v2',
                           layers={'active':1,'pwell':2,'nwell':3,'nplus':4,'pplus':5,'contact':10},
                           ntie_contact_regions=n,ptie_contact_regions=p,masters=rows,
                           missing_contact_geometry=n==0 or p==0,
                           guidance=('No recognized well-contact geometry was found for at least one polarity. Inspect tap-cell identification, instances and export before concluding that geometry or library capability is missing. Do not waive must-connect.' if n==0 or p==0 else
                                     'Recognized contact geometry exists in the masters. Endcaps using TAPCELL_X1 also provide well contacts, even when the regular tap insertion count is zero. Check instances and physical well/contact/metal connectivity for any unresolved connection.'))
with open(str(receipt), 'w', encoding='utf-8') as stream:
    json.dump(dict(top=str(expected_top), top_matched=top_matched, top_pins=top_pins, unmatched_ports=sorted(unmatched_ports),
                   matched_circuits=sorted(matched), failed_circuits=failed, net_warnings=warnings,
                   extraction_issues=extraction_issues,well_tie_evidence=well_tie_evidence,
                   passed=bool(top_matched and not failed and not extraction_issues), **scope), stream)
