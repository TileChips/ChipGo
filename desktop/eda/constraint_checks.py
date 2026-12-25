'''Shared fail-closed endpoint checks; used before PnR and again at signoff.'''
import re
import math
from pathlib import Path


def primary_clock_matches(sdc, config):
    """Match the primary clock in OpenROAD's normalized final SDC."""
    primary = config['CLOCK_PORT']
    periods = []
    for command in re.findall(r'^\s*create_clock\b([^\n]*)', sdc, re.M):
        ports = re.search(r'\[get_ports\s+(?:\{([^}]+)\}|(\S+?))\s*\]', command)
        if not ports or primary not in (ports[1] or ports[2]).split():
            continue
        period = re.search(r'-period\s+(\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\b', command)
        periods.append(float(period[1]) if period else None)
    return (len(periods) == 1 and periods[0] is not None
            and math.isclose(periods[0], config['CLOCK_PERIOD'], abs_tol=1e-6))


def constraint_admission(step_dir, corners, netlist, top, sdc):
    '''Use OpenSTA's evaluated SDC, never a regex approximation of Tcl selectors.'''
    constant_outputs, constant_registers = _analyze_endpoints(netlist, top)
    constants = list(dict.fromkeys(constant_outputs + constant_registers))
    failures = []
    reports = []
    marker = 'check_setup -verbose -unconstrained_endpoints'
    for corner in corners:
        path = Path(step_dir) / corner / 'checks.rpt'
        reports.append(str(path))
        text = path.read_text(errors='replace') if path.is_file() else ''
        section = text.split(marker, 1)[1] if marker in text else None
        if section is None or not unconstrained_are_proven(section, constants):
            failures.append(dict(corner=corner, report=str(path),
                                 reason='missing_check_setup' if section is None else 'incomplete_constraints',
                                 detail=(section or '')[-6000:]))
    if not corners:
        failures.append(dict(reason='missing_sta_corners'))
    return dict(passed=not failures, phase='pre-pnr', sdc=str(sdc),
                constant_endpoints=constants,
                constant_output_endpoints=constant_outputs,
                constant_register_endpoints=constant_registers,
                reports=reports, failures=failures,
                scope='Constraint coverage only; not extracted timing or physical acceptance')

COMMENT_RE=re.compile(r'/\*.*?\*/|//[^\n]*',re.S)
MODULE_HEADER_RE=re.compile(r'(?ms)^[ \t]*module\s+(\\?[A-Za-z_][^\s(;#]*)(.*?)^[ \t]*endmodule\b')
MODULE_KEYWORD_RE=re.compile(r'\b(?:macro)?module\b')
ENDMODULE_TOKEN_RE=re.compile(r'\bendmodule\b')
ASSIGN_RE=re.compile(r'\bassign\b([^;]*);',re.S)
NET_NAME=r'(?:\\[^\s]+|[A-Za-z_][A-Za-z0-9_$]*(?:\[[0-9]+\])?(?:\.[A-Za-z_][A-Za-z0-9_$]*(?:\[[0-9]+\])?)*)'
NET_REF_RE=re.compile(NET_NAME)
SINGLE_NET_RE=re.compile(rf'^{NET_NAME}$')
SKY130_CELL = r'sky130_fd_sc_hd__[a-z0-9_]+_[1-9][0-9]*'
CELL_TYPE = rf'(?:[A-Z][A-Z0-9]*_X[1-9][0-9]*|{SKY130_CELL})'
CELL_INSTANCE_RE = re.compile(rf'(?<![A-Za-z0-9_$])({CELL_TYPE})\s+(\\?[^\s()]+)\s*\((.*?)\)\s*;', re.S)
PIN_RE=re.compile(r'\.([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*([^)]*?)\s*\)')
# Cell names and strengths from the pinned NangateOpenCellLibrary typical Liberty.
NANGATE_CELLS = frozenset(
    f'{family}_X{strength}'
    for families, strengths in (
        ('AND2 AND3 AND4 AOI21 AOI22 AOI211 AOI221 AOI222 NAND2 NAND3 NAND4 NOR2 NOR3 NOR4 '
         'OAI21 OAI22 OAI211 OAI221 OAI222 OR2 OR3 OR4', (1, 2, 4)),
        ('ANTENNA FA TAPCELL HA LOGIC0 LOGIC1 OAI33 TINV TLAT', (1,)),
        ('BUF FILLCELL INV', (1, 2, 4, 8, 16, 32)),
        ('CLKBUF', (1, 2, 3)),
        ('CLKGATETST CLKGATE', (1, 2, 4, 8)),
        ('DFFRS DFFR DFFS DFF DLH DLL MUX2 SDFFRS SDFFR SDFFS SDFF XNOR2 XOR2', (1, 2)),
        ('TBUF', (1, 2, 4, 8, 16)),
    )
    for family in families.split()
    for strength in strengths
)
STORAGE_CELL_RE = re.compile(r'(?:S?DFF(?:R|S|RS)?|DL[HL]|TLAT)_X[12]')
SKY130_DFF_RE = re.compile(r'sky130_fd_sc_hd__dfxtp_[124]')
TIE_CELLS = frozenset({'LOGIC0_X1', 'LOGIC1_X1'})
CONST_LITERAL_RE=re.compile(r'''^(\d+)'([bodhBODH])([0-9a-fA-F_]+)$''')
BIT_SUFFIX_RE=re.compile(r'(?:\[[0-9]+\])+$')
INPUT_PIN_RE = re.compile(r'(?:[AB][1-4]?|C[12]?)')
KNOWN_INPUT_PINS = frozenset({'D','CK','CLK','G','E','SE','SI','TE','RN','SN','CI','EN','OE','VDD','VSS'})
NON_INSTANCE_KEYWORDS=frozenset({'module','macromodule','input','output','inout','wire','reg','logic','assign','parameter','localparam','function','task','generate','endgenerate','if','else','always','always_comb','always_ff','always_latch','initial','final','begin','end','case','endcase','for','while','repeat','forever','integer','genvar','real','time','event','typedef','struct','union','enum','package','endpackage','import','export','specify','endspecify','primitive','endprimitive','table','endtable'})
GENERIC_INSTANCE_RE=re.compile(r'(?<![A-Za-z0-9_$])(\\?[A-Za-z_][A-Za-z0-9_$]*)\s+(?:#[ \t]*\([^;]*?\)\s*)?(\\?[^\s(]+)\s*\(',re.S)
PARAM_INSTANCE_RE=re.compile(r'(?<![A-Za-z0-9_$])(\\?[A-Za-z_][A-Za-z0-9_$]*)\s*#[ \t]*\(')

def _normalize(name):
    '''Strip whitespace and a leading Verilog escaped-identifier backslash.'''
    return name.strip().lstrip('\\')

def _strip_comments(text):
    '''Remove netlist comments so commented-out logic can never prove anything.'''
    return COMMENT_RE.sub(' ', text)

def _module_map(nl):
    '''Return fully recognized modules, {} for a pure fragment, else None.

    A netlist that contains module/endmodule tokens but cannot be matched
    structurally is malformed for this proof and must never be scanned as one
    implicit module: that would let a constant in a helper module prove a top
    endpoint.  Token counts must agree exactly with the matched modules.
    '''
    text=_strip_comments(nl)
    matches=list(MODULE_HEADER_RE.finditer(text))
    module_tokens=len(MODULE_KEYWORD_RE.findall(text))
    end_tokens=len(ENDMODULE_TOKEN_RE.findall(text))
    if not matches:
        return {} if not module_tokens and not end_tokens else None
    if module_tokens!=len(matches) or end_tokens!=len(matches):
        return None
    modules={}
    for match in matches:
        body=match.group(2)
        if MODULE_KEYWORD_RE.search(body):
            return None
        modules.setdefault(_normalize(match.group(1)),[]).append(body)
    return modules

def _has_foreign_instance(module):
    '''True when the module mixes in instances this proof cannot classify.'''
    for cell, _, ports in CELL_INSTANCE_RE.findall(module):
        if re.fullmatch(r'(?:FILLCELL_X(?:1|2|4|8|16|32)|TAPCELL_X1)', cell):
            remaining = re.sub(r'\.(?:VDD|VSS)\s*\(\s*[^(),]+\s*\)\s*,?', '', ports)
            if remaining.strip():
                return True
    for pattern in (GENERIC_INSTANCE_RE,PARAM_INSTANCE_RE):
        for match in pattern.finditer(module):
            kind=_normalize(match.group(1))
            if kind in NON_INSTANCE_KEYWORDS:continue
            if kind in NANGATE_CELLS:continue
            if re.fullmatch(SKY130_CELL,kind) and CELL_INSTANCE_RE.match(module,match.start()):continue
            return True
    return False

def _module_body(nl,top=None):
    '''Resolve one fully validated module body, else None (fail closed).

    A netlist fragment without any module/endmodule token is treated as a
    single legacy implicit module.  Malformed, duplicated, overlapping,
    nested, single-line or otherwise unrecognized module structure resolves
    to None.  An instance outside the mapped cell naming convention resolves to None
    because its pin directions and drivers cannot be classified, so no
    constant waiver may be derived from that module.
    '''
    modules=_module_map(nl)
    if modules is None:return None
    if not modules:
        module=_strip_comments(nl)
    elif top is None:
        if len(modules)!=1:return None
        bodies=next(iter(modules.values()))
        if len(bodies)!=1:return None
        module=bodies[0]
    else:
        bodies=modules.get(_normalize(str(top)),[])
        if len(bodies)!=1:return None
        module=bodies[0]
    return None if _has_foreign_instance(module) else module

def _single_net(text):
    '''Return a single net reference, or None for a literal or an expression.'''
    value=text.strip()
    return value if SINGLE_NET_RE.fullmatch(value) else None

def _literal_constant(text):
    '''Return 0/1 for a literal that is provably all-zero or all-one, else None.

    x/z digits, out-of-range values and any non-literal text return None, i.e.
    they never prove anything.
    '''
    literal=text.strip().replace('_','')
    match=CONST_LITERAL_RE.fullmatch(literal)
    if match:
        width=int(match.group(1))
        if width<1 or width>4096:return None
        try:
            value=int(match.group(3),{'b':2,'o':8,'d':10,'h':16}[match.group(2).lower()])
        except ValueError:
            return None
        if value>=(1<<width):return None
        if value==0:return 0
        if value==(1<<width)-1:return 1
        return None
    if re.fullmatch(r'\d+',literal):
        if int(literal)==0:return 0
        if int(literal)==1:return 1
    return None

def _net_root(net):
    '''Strip trailing bit selects; a whole-net driver also drives every bit.'''
    return BIT_SUFFIX_RE.sub('',net)

def is_known_cell_input(cell, pin):
    '''Recognized cell inputs; every other pin is a possible driver.'''
    if SKY130_DFF_RE.fullmatch(cell):
        return pin in ('CLK','D')
    if cell not in NANGATE_CELLS:
        return False
    return (pin in KNOWN_INPUT_PINS or INPUT_PIN_RE.fullmatch(pin) is not None
            or (pin == 'S' and cell in ('MUX2_X1', 'MUX2_X2')))

def _net_proof(module):
    '''(tied, aliases, ambiguous, whole_targets, unsafe) from the module.'''
    tied={}
    unsafe=set()
    for cell, _, ports in CELL_INSTANCE_RE.findall(module):
        pins = PIN_RE.findall(ports)
        nangate_tie = cell in TIE_CELLS and len(pins) == 1 and pins[0][0] == 'Z'
        sky_tie = (cell=='sky130_fd_sc_hd__conb_1' and bool(pins) and
                   len({pin for pin,_ in pins})==len(pins) and all(pin in ('HI','LO') for pin,_ in pins))
        if nangate_tie or sky_tie:
            for _, value in pins:
                net = _single_net(value)
                if net is not None:
                    net = _normalize(net)
                    tied[net] = tied.get(net, 0) + 1
            continue
        if ports.strip() and not pins:
            unsafe.update(_normalize(net) for net in NET_REF_RE.findall(ports))
        for pin, value in pins:
            if not is_known_cell_input(cell, pin):
                unsafe.update(_normalize(net) for net in NET_REF_RE.findall(value))
    drivers={}
    blocked=set()
    whole_targets=set()
    for statement in ASSIGN_RE.findall(module):
        if '=' not in statement:
            continue
        left,right=statement.split('=',1)
        target=_single_net(left)
        source=_single_net(right)
        if target is not None and source is not None:
            target=_normalize(target)
            drivers.setdefault(target,[]).append(_normalize(source))
            if _net_root(target)==target:whole_targets.add(target)
        elif target is not None and _literal_constant(right) is not None:
            target=_normalize(target)
            drivers.setdefault(target,[]).append(right.strip())
            if _net_root(target)==target:whole_targets.add(target)
        else:
            # A multi-bit, conditional or otherwise non-trivial driver cannot be
            # modelled as an alias; block every net named on its left-hand side.
            for net in NET_REF_RE.findall(left):
                net=_normalize(net)
                blocked.add(net)
                if _net_root(net)==net:whole_targets.add(net)
    ambiguous=set(blocked)
    # Duplicate assigns, a tie plus an assign, and multiple tie cells on one net
    # are all multiple drivers: never waive them, or any chain through them.
    ambiguous.update(target for target,sources in drivers.items() if len(sources)!=1)
    ambiguous.update(target for target in drivers if target in tied)
    ambiguous.update(target for target in drivers if target in unsafe)
    ambiguous.update(net for net,count in tied.items() if count>1)
    aliases={target:sources[0] for target,sources in drivers.items()
             if len(sources)==1 and target not in ambiguous}
    return tied,aliases,ambiguous,whole_targets,unsafe

def _is_constant(net,tied,aliases,ambiguous,whole_targets,unsafe):
    '''True only when net resolves to a unique tie or all-0/all-1 literal.'''
    net=_normalize(net)
    seen=set()
    while True:
        if net in ambiguous or net in unsafe:return False
        root=_net_root(net)
        if root!=net and root in whole_targets:return False
        if _literal_constant(net) is not None:return True
        if net in tied:return tied[net]==1
        if net in seen or net not in aliases:return False
        seen.add(net)
        net=aliases[net]

def _output_endpoints(module):
    ports=[]
    for width,name in re.findall(r'\boutput\s+(?:wire\s+)?(\[\s*\d+\s*:\s*\d+\s*\])?\s*(\\?[^\s;,]+)\s*;',module):
        name=_normalize(name)
        if width:
            hi,lo=map(int,re.findall(r'\d+',width))
            if abs(hi-lo)>4096:continue
            ports.extend(f'{name}[{i}]' for i in range(min(hi,lo),max(hi,lo)+1))
        else:
            ports.append(name)
    return list(dict.fromkeys(ports))

def _constant_outputs(module,tied,aliases,ambiguous,whole_targets,unsafe):
    return [endpoint for endpoint in _output_endpoints(module)
            if _is_constant(endpoint,tied,aliases,ambiguous,whole_targets,unsafe)]

def _constant_register_inputs(module,tied,aliases,ambiguous,whole_targets,unsafe):
    proven=[]
    for cell,instance,ports in CELL_INSTANCE_RE.findall(module):
        if not (STORAGE_CELL_RE.fullmatch(cell) or SKY130_DFF_RE.fullmatch(cell)):
            continue
        data=[value for name,value in PIN_RE.findall(ports) if name=='D']
        if len(data)!=1 or not _is_constant(data[0],tied,aliases,ambiguous,whole_targets,unsafe):
            continue
        instance=_normalize(instance)
        if instance:
            proven.append(f'{instance}/D')
    return list(dict.fromkeys(proven))

def _analyze_endpoints(nl,top=None):
    module=_module_body(nl,top)
    if module is None:return [],[]
    tied,aliases,ambiguous,whole_targets,unsafe=_net_proof(module)
    return (_constant_outputs(module,tied,aliases,ambiguous,whole_targets,unsafe),
            _constant_register_inputs(module,tied,aliases,ambiguous,whole_targets,unsafe))

def proven_constant_outputs(nl,top=None):
    '''Top output bits proven tied by Nangate45 logic-constant cells or all-0/all-1 literals.

    The scan is scoped to one fully recognized module: a same-named output or
    assign in a helper or macro module can never prove a top-level output
    constant. If the module structure is malformed, the top is missing or
    duplicated, a foreign instance is present, or a driver is not unique, no
    waiver is returned and the unconstrained-endpoint problem is kept.
    '''
    return _analyze_endpoints(nl,top)[0]

def proven_constant_register_inputs(nl,top=None):
    '''Waive internal register D endpoints whose data input is statically constant.

    OpenSTA reports a register whose D pin has no timing arc -- because the data
    input is tied to a constant -- as an unconstrained endpoint, exactly like a
    tied top-level output. A constant data input carries no signal to time, so
    the endpoint is not a coverage gap. The proof is as strict as the
    constant-output proof and fails closed: the D net must resolve, through
    unique simple assigns only, to a net driven by a single logic-constant cell inside
    the same module, or be an all-0/all-1 literal. Multi-driver, cyclic, x/z,
    conditional/concatenated, foreign-instance and cross-module evidence waives
    nothing, and only the ``D`` pin of an exact Nangate45 storage cell is considered.
    '''
    return _analyze_endpoints(nl,top)[1]

def proven_constant_endpoints(nl,top=None):
    '''Every endpoint that provably carries no data, in a stable order.'''
    outputs,registers=_analyze_endpoints(nl,top)
    return list(dict.fromkeys(outputs+registers))

def unconstrained_are_proven(section,constant_endpoints):
    warnings=re.findall(r'Warning: ([^\n]+)',section)
    endpoints=re.findall(r'^\s{2,}(\S+)\s*$',section,re.M)
    accepted=[('There is 1 unconstrained endpoint.' if len(endpoints)==1 else f'There are {len(endpoints)} unconstrained endpoints.')] if endpoints else []
    return warnings==accepted and len(endpoints)==len(set(endpoints)) and not (set(endpoints)-set(constant_endpoints))
