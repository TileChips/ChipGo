"""Bounded read-only resource/job evidence, without shell or Docker mutation."""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import subprocess
from resources import resource_policy


def docker(*args):
    result = subprocess.run(['docker', *args], capture_output=True, text=True, timeout=12)
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or f'docker exit {result.returncode}')
    return result.stdout


def admission(policy, minimum):
    ready = policy['memoryMiB'] >= minimum
    return dict(ready=ready, status='ready' if ready else 'waiting-resources',
                requiredMiB=minimum, availableBudgetMiB=policy['memoryMiB'],
                note='Point-in-time observation, not a reservation. Recheck before launching; never stop another job automatically.')


def log_tail(filename, mounts):
    file = Path(filename).resolve(strict=True)
    roots = [Path(m['Source']).resolve() for m in mounts if m.get('Type') == 'bind' and m.get('Source')]
    if not any(file.is_relative_to(root) for root in roots) or file.suffix.lower() not in ('.log', '.rpt') or not file.is_file():
        raise ValueError('Log must be a .log/.rpt file inside the selected container bind mount')
    with file.open('rb') as stream:
        stat = file.stat()
        stream.seek(max(0, stat.st_size - 16000))
        text = stream.read(16000).decode(errors='replace')
    return dict(path=str(file), bytes=stat.st_size, modifiedAt=datetime.fromtimestamp(stat.st_mtime, timezone.utc).isoformat(),
                tail=text, truncated=stat.st_size > 16000,
                note='Log freshness is evidence of output activity, not proof of acceptance or a deadlock.')


def snapshot(minimum=512, container=None, log_path=None):
    result = dict(observedAt=datetime.now(timezone.utc).isoformat(), acceptance=None)
    try:
        policy = resource_policy()
        result.update(resources=policy, admission=admission(policy, minimum))
    except RuntimeError as error:
        result.update(resources=None, admission=dict(ready=False, status='waiting-resources', reason=str(error)))
    try:
        # Short-lived --rm probes may exit between ps and inspect. Refresh
        # the snapshot without weakening explicit job or daemon errors.
        for retry in range(3):
            names = [container] if container else docker('ps', '--format', '{{.ID}}').splitlines()[:32]
            try:
                rows = json.loads(docker('inspect', *names)) if names else []
                break
            except RuntimeError as error:
                if container or retry == 2 or not re.search(r'no such (?:object|container)', str(error), re.I):
                    raise
        result['jobs'] = [dict(id=r['Id'], name=r['Name'].lstrip('/'), image=r.get('Config', {}).get('Image'),
                               state=r['State'], memoryLimitMiB=r['HostConfig'].get('Memory', 0) // 1048576,
                               cpuLimit=r['HostConfig'].get('NanoCpus', 0) / 1e9) for r in rows]
        if log_path:
            try:
                result['log'] = log_tail(log_path, rows[0].get('Mounts', []))
            except (OSError, ValueError) as error:
                result['log'] = dict(status='unavailable', diagnosticError=str(error), acceptance=None,
                                     note='Log-path/read failure only; Docker and design execution state are unchanged.')
        result['dockerAvailable'] = True
    except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired) as error:
        if container and re.search(r'no such (?:object|container)', str(error), re.I):
            try:
                docker('info', '--format', '{{.ServerVersion}}')
                result.update(dockerAvailable=True, jobs=[], selectedContainerStatus='not-found',
                              diagnosticWarning=str(error),
                              note='Selected container no longer exists; it may have completed. Check the durable run status; this is not a design failure.')
                return result
            except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired):
                pass
        result.update(dockerAvailable=False, diagnosticError=str(error))
        result['admission'].update(ready=False, status='diagnostic-error')
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--minimum-memory-mib', type=int, default=512)
    parser.add_argument('--container')
    parser.add_argument('--log-path')
    args = parser.parse_args()
    if not 512 <= args.minimum_memory_mib <= 1048576:
        parser.error('Invalid minimum memory')
    if args.container and not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}', args.container):
        parser.error('Invalid container name')
    if args.log_path and not args.container:
        parser.error('Log requires a selected container')
    print(json.dumps(snapshot(args.minimum_memory_mib, args.container, args.log_path)))
