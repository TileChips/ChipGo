"""Host-aware tool budgets, independent of model request/token budgets."""
import os
from pathlib import Path


def host_counters(proc=Path('/proc')):
    """Host-wide gauges for the SSH header. Guest ticks are already in user/nice."""
    try:
        with (proc/'stat').open() as stream:
            name,*values = stream.readline().split()
        ticks = list(map(int,values[:8]))
        memory = {}
        for line in (proc/'meminfo').read_text().splitlines():
            key, value = line.split(':',1)
            if key in ('MemTotal','MemAvailable'):
                memory[key] = int(value.split()[0])
        total,available = memory['MemTotal'],memory['MemAvailable']
        if name == 'cpu' and len(ticks) >= 5 and 0 <= available <= total and total > 0:
            return {'ticks':sum(ticks), 'idle':ticks[3]+ticks[4],
                    'memoryPercent':round(100*(total-available)/total,1)}
    except (OSError,ValueError,KeyError,IndexError):
        pass
    return None


def configure_swap(spec):
    limit=(spec.get('harness') or {}).get('resource_admission',{}).get('swap_limit_mib')
    if limit is not None:
        if type(limit) is not int or not 0<=limit<=32768:
            raise ValueError('Invalid swap limit in admitted runtime')
        os.environ['CHIPGO_EDA_SWAP_MIB']=str(limit)


def cloud_limits(cpus, total, available, group, root):
    """Account for quotas inherited from ancestor cgroups as well as the leaf."""
    while group.is_relative_to(root):
        cpu = group/'cpu.max'
        if cpu.is_file():
            quota, period = cpu.read_text().split()
            if quota != 'max':
                cpus = min(cpus, max(1, int(quota)//int(period)))
        limit = group/'memory.max'
        if limit.is_file():
            size = limit.read_text().strip()
            if size != 'max':
                total = min(total,int(size)//(1024**2))
                available = min(available,(int(size)-int((group/'memory.current').read_text()))//(1024**2))
        if group == root:
            break
        group = group.parent
    return cpus,total,available


_capacity_sample = None


def runtime_capacity():
    import time
    global _capacity_sample
    ref = os.environ['CHIPGO_EDA_IMAGE']
    platform = os.environ['CHIPGO_EDA_PLATFORM']
    key = (os.environ.get('DOCKER_HOST'), os.environ.get('DOCKER_CONTEXT'), ref, platform)
    if _capacity_sample and _capacity_sample[2] == key and time.monotonic() - _capacity_sample[0] < 0.5:
        return _capacity_sample[1]
    # Sample Linux VM capacity, not macOS/Windows host RAM. Only the trusted
    # project supervisor runs outside Linux. No input mounts or credentials.
    import subprocess
    data = subprocess.check_output(['docker', 'run', '--rm', '--pull=never',
        '--platform', platform, '--network=none', '--read-only', '--cap-drop=ALL',
        '--security-opt=no-new-privileges', '--entrypoint', 'sh', ref,
        '-ec', 'nproc; cat /proc/meminfo'], text=True, timeout=15)
    cores, info = data.split('\n', 1)
    _capacity_sample = (time.monotonic(), (int(cores), info), key)
    return _capacity_sample[1]


def resource_policy(meminfo=None, cpus=None):
    cloud = os.environ.get('CHIPGO_SSH_PARALLEL') == '1'
    detect = meminfo is None
    if meminfo is None:
        meminfo = {}
        if os.environ.get('CHIPGO_EDA_IMAGE') and not cloud and not Path('/proc/meminfo').is_file():
            count, info = runtime_capacity()
            cpus = cpus or count
        else:
            info = Path('/proc/meminfo').read_text()
        for line in info.splitlines():
            key, value = line.split(':', 1)
            meminfo[key] = int(value.strip().split()[0]) * 1024
    mib = 1024 ** 2
    total = meminfo['MemTotal'] // mib
    available = meminfo.get('MemAvailable', meminfo['MemTotal']) // mib
    cpus = cpus or (len(os.sched_getaffinity(0)) if cloud and hasattr(os,'sched_getaffinity') else os.cpu_count()) or 1
    if cloud and detect:
        root = Path('/sys/fs/cgroup')
        for line in Path('/proc/self/cgroup').read_text().splitlines():
            if line.startswith('0::'):
                group = (root/line[3:].lstrip('/')).resolve()
                cpus,total,available = cloud_limits(cpus,total,available,group if group.is_relative_to(root) else root,root)
                break
    reserve_mib = os.environ.get('CHIPGO_EDA_RESERVE_MIB')
    if reserve_mib is not None and (not reserve_mib.isdecimal() or int(reserve_mib) < 1024):
        raise RuntimeError('CHIPGO_EDA_RESERVE_MIB must be an integer of at least 1024 MiB')
    reserve = max(1024, total // 5) if reserve_mib is None else int(reserve_mib)
    memory = available - reserve
    if memory < 512:
        raise RuntimeError('Insufficient available RAM: wait for other tools to finish; no run started')
    # Permit bounded use of existing host swap for short synthesis peaks. Keep
    # at least half free for the host; never create swap or allow unlimited use.
    requested = os.environ.get('CHIPGO_EDA_SWAP_MIB')
    if requested is not None and (not requested.isdigit() or not 0 <= int(requested) <= 32768):
        raise RuntimeError('CHIPGO_EDA_SWAP_MIB must be an integer between 0 and 32768')
    swap_limit = memory // 2 if requested is None else int(requested)
    swap = max(0, min(meminfo.get('SwapFree', 0) // mib // 2, swap_limit))
    cap = os.environ.get('EDA_BUILD_JOBS', str(cpus) if cloud else '8')
    if not cap.isdecimal() or int(cap) < 1:
        raise RuntimeError('EDA_BUILD_JOBS must be a positive integer')
    jobs = max(1, min(cpus, memory // 1536, int(cap)))
    return dict(memoryMiB=memory, cpus=jobs, hostAvailableMiB=available,
                hostTotalMiB=total, reserveMiB=reserve, swapMiB=swap)


def docker_resources(policy=None):
    p = policy or resource_policy()
    return ['--cpus', str(p['cpus']), '--memory', f"{p['memoryMiB']}m",
            '--memory-swap', f"{p['memoryMiB'] + p.get('swapMiB',0)}m", '-e', f"EDA_BUILD_JOBS={p['cpus']}",
            '-e', f"OMP_NUM_THREADS={p['cpus']}"]


def drc_policy(policy, grouped_deck, gds_bytes, bounds):
    # Bound both stream size and die dimensions: a tiny hierarchical GDS
    # can describe a large array. The crossover is workload dependent.
    if grouped_deck and gds_bytes <= 512*1024 and len(bounds) == 4:
        width, height = bounds[2]-bounds[0], bounds[3]-bounds[1]
        if 0 < max(width,height) <= 128 and min(width,height) > 0:
            return {**policy,'cpus':min(4,policy['cpus'])}
    return policy
