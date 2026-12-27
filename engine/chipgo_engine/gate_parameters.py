"""Restore erased elaboration metadata for simulation, never reparameterize gates.

The original mapped netlist is retained byte-for-byte. A simulation-only copy
adds constant parameter declarations and fatal guards from the tool's elaborated
JSON header. Functional clock-buffer distribution may also be idealized; data connectivity, physical artifacts and the testbench remain unchanged.
"""
import json
from pathlib import Path
import re
from common import sha


def verilog_defines(config):
    defines = config.get('VERILOG_DEFINES') or []
    if not isinstance(defines, list) or any(
        not isinstance(define, str) or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*(?:=[^\x00\r\n]*)?', define)
        for define in defines
    ):
        raise ValueError('Invalid Verilog define')
    return ['-D' + define for define in defines]

def simulation_netlist(bench, netlist, out, top):
    from functional_clocks import clock_view
    netlist, out, bench = Path(netlist), Path(out), Path(bench)
    text=netlist.read_text()
    original=text
    headers=list((bench/'runs/flow').glob(f'*-yosys-jsonheader/{top}.h.json'))
    if len(headers)>1: raise ValueError('Ambiguous elaboration header')
    params=json.loads(headers[0].read_text())['modules'][top].get('parameter_default_values',{}) if headers else {}
    adaptation=None
    if params:
        matches=list(re.finditer(r'(?m)^\s*module\s+'+re.escape(top)+r'\s*\([^;]*\)\s*;',text))
        if len(matches)!=1: raise ValueError('Cannot safely restore elaborated parameter metadata')
        declarations=[]
        for name,bits in params.items():
            if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_$]*',name) or not isinstance(bits,str) or not re.fullmatch(r'[01]{1,4096}',bits):
                raise ValueError('Unsupported elaborated parameter: '+name)
            value=f"{len(bits)}'b{bits}"
            declarations.append(f'parameter [{len(bits)-1}:0] {name} = {value};\ninitial if ({name} !== {value}) $fatal(1, "Mapped netlist parameter mismatch: {name}");')
        if re.search(r'\bparameter\b',text): raise ValueError('Mapped netlist already declares parameters')
        pos=matches[0].end()
        text=text[:pos]+'\n'+'\n'.join(declarations)+'\n'+text[pos:]
        adaptation=dict(kind='elaboration-parameter-guards',parameters=params,header_sha256=sha(headers[0]))
    config=json.loads((bench/'config.json').read_text()) if (bench/'config.json').is_file() else {}
    text, clock = clock_view(text,top,config.get('CLOCK_PORT'))
    if clock:
        clock_view_file=out/'functional-clock-view.json'
        clock_view_file.write_text(json.dumps(clock,indent=2))
        adaptation=adaptation or dict(kind='functional-clock-view')
        adaptation['functional_clocks']=dict(kind=clock['kind'],clock=clock['clock'],normalized_pins=len(clock['changed_clock_pins']),
            unresolved_clocks=clock['unresolved_clocks'],evidence=str(clock_view_file),evidence_sha256=sha(clock_view_file),
            adapter_sha256=sha(Path(__file__).with_name('functional_clocks.py')),scope=clock['scope'])
    if text==original: return netlist,None
    target=out/'mapped-simulation.v';target.write_text(text)
    adaptation.update(original_netlist_sha256=sha(netlist),simulation_netlist_sha256=sha(target),
        note='Simulation-only elaboration metadata / pure identity clock distribution; physical netlist and testbench unchanged. Actual clock timing is checked separately by STA.')
    return target,adaptation
