"""Check the declared and previously observed top-level signal interface."""
import hashlib
import json
import re
from pathlib import Path

from common import ORFS_PLATFORMS, RUNTIME, read, save, sha
from file_lock import exclusive_lock
from orfs_flow import isolated_power_inputs


def header_ports(file, top):
    ports = read(file)['modules'][top]['ports']
    result = {}
    for name, port in ports.items():
        if port['direction'] not in ('input', 'output', 'inout') or not port['bits']:
            raise ValueError('Invalid elaborated port: ' + name)
        result[name] = dict(direction=port['direction'], width=len(port['bits']),
                            offset=int(port.get('offset', 0)), upto=port.get('upto', 0) in (1,'1'))
    return result


def mapped_ports(file, top):
    text = file.read_text(encoding='utf-8')
    module = re.search(r'(?ms)^module\s+'+re.escape(top)+r'\s*\((.*?)\);(.*?)^endmodule', text)
    if not module:
        raise ValueError('Mapped netlist lacks the top-level module')
    names = [item.strip().lstrip('\\') for item in module[1].split(',') if item.strip()]
    ports = {}
    for direction, left, right, declarations in re.findall(
            r'(?m)^\s*(input|output|inout)\s+(?:wire\s+|signed\s+)*(?:\[\s*(-?\d+)\s*:\s*(-?\d+)\s*\]\s*)?([^;]+);', module[2]):
        msb, lsb = (int(left), int(right)) if left else (0, 0)
        for item in declarations.split(','):
            name = item.strip().lstrip('\\')
            if name in ports:
                raise ValueError('Duplicate mapped port: '+name)
            ports[name] = dict(direction=direction, width=abs(msb-lsb)+1, offset=min(msb,lsb), upto=msb<lsb)
    if len(names)!=len(set(names)) or set(names)!=set(ports):
        raise ValueError('Mapped port declarations do not match the module interface')
    return {name:ports[name] for name in names}


def tool_interface(root, top):
    mapped = root/'1_2_yosys.v'
    if mapped.is_file() and mapped.resolve().is_relative_to(root.resolve()):
        return mapped_ports(mapped, top), mapped
    files = sorted(root.glob(f'*-yosys-jsonheader/{top}.h.json')) or sorted(root.glob(f'final/json_h/{top}.h.json'))
    if len(files) != 1 or not files[0].resolve().is_relative_to(root.resolve()):
        raise ValueError('Top-level tool interface evidence is missing or ambiguous')
    return header_ports(files[0], top), files[0]


def rtl_inputs(hashes, *, isolated_power=False):
    return {name.replace('\\','/'): digest for name, digest in hashes.items()
            if Path(name).suffix.lower() in ('.v','.sv','.vh','.svh','.vhd','.vhdl')
            and not (isolated_power and name.replace('\\','/').startswith('tests/power/'))
            and not re.search(r'(^|[/\\])(?:verification|_acceptance)[/\\]', name)}


def cancelled_before_synthesis(job):
    try:
        desktop = read(job/'desktop-status.json')
        state = read(job/'status.json')
        event = state['last_event']
        return (desktop['state'] == 'cancelled' and state['stage_index'] == 0
                and state['failed'] is False and state['attempt'] == 1
                and event['phase'] == 'input_frozen' and event['action'] in ('new_attempt', 'review')
                and not any(job.glob('attempt-*/synthesis-*.json*')))
    except (OSError, ValueError, KeyError, TypeError):
        return False


def historical_interface(tags, top, task, input_hashes, isolated_power):
    for tag in tags:
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,60}', tag):
            continue
        job = RUNTIME/'runs'/tag
        if job.is_symlink():
            continue
        if not (job/'manifest.json').is_file():
            continue
        manifest = read(job/'manifest.json')
        identity = manifest.get('task') or {}
        sources = []
        for attempt in sorted(job.glob('attempt-*')):
            for platform in ORFS_PLATFORMS:
                sources.extend(attempt.glob(f'implementation/results/{platform}/*/base'))
            sources.append(attempt/'input/runs/flow')
        original = manifest.get('inputs') or {}
        if identity.get('id') != task.get('id') or identity.get('version') != task.get('version'):
            continue
        for root in sources:
            try:
                ports, file = tool_interface(root, top)
                return dict(ports=ports, source=dict(run=tag, path=file.relative_to(job).as_posix(), sha256=sha(file)))
            except (OSError, ValueError, KeyError):
                continue
        original_work = job/'attempt-01'
        ignore_workload = isolated_power and isolated_power_inputs(original_work, manifest.get('admitted_config', {}))
        previous_rtl = rtl_inputs(original, isolated_power=ignore_workload)
        if (previous_rtl and previous_rtl != rtl_inputs(input_hashes, isolated_power=ignore_workload)
                and not cancelled_before_synthesis(job)):
            raise ValueError('Original elaborated interface is unavailable for changed RTL; establish the baseline using the preserved input')
    return None


def check_interface(job, work, root, top, task, *, lock=None, history=(), input_hashes=None):
    definition = task.get('requirements',{}).get('definition',{})
    boundary = (definition.get('benchmark') or {}).get('boundary')
    if not boundary and not lock:
        return None
    receipt = work/'design-boundary.json'
    result = dict(schema=1, top=top, status='checked', kind=boundary['kind'] if boundary else 'observed-top',
                  area=dict(die_area_um=(definition.get('physical') or {}).get('die_area_um'),
                            max_instance_area_um2=(definition.get('limits') or {}).get('max_area')))
    try:
        ports, file = tool_interface(root, top)
        source = dict(run=job.name, path=file.relative_to(job).as_posix(), sha256=sha(file))
        result.update(source=source, interface_sha256=interface_hash(ports),
                      signal_pins=sum(port['width'] for port in ports.values()), port_count=len(ports))
        declared = {port['name']:port for port in boundary['ports']} if boundary else {}
        if boundary:
            result['pins_by_role'] = {role:sum(port['width'] for port in declared.values() if port['role']==role)
                                      for role in ('compute','debug','integration')}
            expected = {name:{key:port[key] for key in ('direction','width')} for name,port in declared.items()}
            observed = {name:{key:port[key] for key in ('direction','width')} for name,port in ports.items()}
            if expected != observed:
                result['differences'] = interface_diff(expected, observed)
                raise ValueError('Elaborated ports differ from the confirmed benchmark boundary')
        if lock:
            lock = Path(lock)
            lock.parent.mkdir(parents=True, exist_ok=True)
            with exclusive_lock(lock.with_suffix('.lock')):
                identity = dict(task_id=task['id'], task_version=task['version'], top=top)
                if lock.is_file():
                    baseline = read(lock)
                    if any(baseline.get(key) != value for key,value in identity.items()):
                        raise ValueError('Task interface lock identity changed')
                else:
                    config_file = work/'input/config.json'
                    isolated = config_file.is_file() and isolated_power_inputs(work, read(config_file))
                    previous = None if boundary else historical_interface(history, top, task, input_hashes or {}, isolated)
                    baseline = dict(schema=1, **identity, **(previous or dict(ports=ports, source=source)))
                    save(lock, baseline)
                if baseline['ports'] != ports or list(baseline['ports'])!=list(ports):
                    result['differences'] = interface_diff(baseline['ports'], ports)
                    result['differences']['order_changed']=list(baseline['ports'])!=list(ports)
                    raise ValueError('Top-level ports changed within the task version')
                result['baseline'] = baseline['source']
        result['passed'] = True
    except (OSError, ValueError, KeyError, TypeError) as error:
        result.update(passed=False,status='rejected',error=str(error),
                      failure_category='design_interface_changed' if 'differences' in result else 'interface_evidence_missing')
    save(receipt, result)
    return result


def interface_hash(ports):
    return hashlib.sha256(json.dumps(list(ports.items()),sort_keys=True,separators=(',',':')).encode()).hexdigest()


def verified_interface(work, top, task):
    definition=(task or {}).get('requirements',{}).get('definition',{})
    required=(definition.get('benchmark') or {}).get('boundary')
    runtime=work.parent/'desktop-task.json'
    lock=read(runtime).get('interfaceLock') if runtime.is_file() else None
    if not required and not lock:
        return True
    try:
        ports, source=tool_interface(work/'input/runs/flow',top)
        receipt=read(work/'design-boundary.json')
        if receipt.get('passed') is not True or receipt['source']['sha256']!=sha(source) or receipt['interface_sha256']!=interface_hash(ports):
            return False
        if required:
            expected={row['name']:(row['direction'],row['width']) for row in required['ports']}
            if expected!={name:(row['direction'],row['width']) for name,row in ports.items()}:
                return False
        if not lock:
            return True
        baseline=read(lock)
        return (baseline.get('task_id')==task.get('id') and baseline.get('task_version')==task.get('version')
                and baseline.get('top')==top and interface_hash(baseline['ports'])==interface_hash(ports))
    except (OSError,ValueError,KeyError,TypeError):
        return False


def interface_diff(expected, observed):
    return dict(removed=sorted(expected.keys()-observed.keys())[:16],
                added=sorted(observed.keys()-expected.keys())[:16],
                changed=sorted(key for key in expected.keys()&observed.keys() if expected[key]!=observed[key])[:16])


def measured_die_area(file):
    with file.open(encoding='utf-8',errors='replace') as stream:
        header=stream.read(32768)
    units=re.search(r'\bUNITS\s+DISTANCE\s+MICRONS\s+(\d+)\s*;',header)
    die=re.search(r'\bDIEAREA\s+\(\s*(-?\d+)\s+(-?\d+)\s*\)\s+\(\s*(-?\d+)\s+(-?\d+)\s*\)\s*;',header)
    if not units or not die or int(units[1])<=0:
        raise ValueError('No rectangular die area in final DEF header')
    dbu=int(units[1])
    return [int(value)/dbu for value in die.groups()],1/dbu
