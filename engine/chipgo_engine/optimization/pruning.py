"""Conservative comparisons between candidates from one sealed checkpoint."""
import re
from threading import Lock
import time

from routing_progress import iterations

WINDOW = 3
POLL_SECONDS = 5
MAX_LOG_BYTES = 8 * 1024 * 1024
ITERATION_START = re.compile(r'Start (\d+)\w+ optimization iteration\.')


def _worse(a, b):
    """A timing deficit and a physical disadvantage, with no observed tradeoff."""
    if a['stage'] != b['stage'] or not a.get('corner') or a['corner'] != b.get('corner'):
        return False
    left, right = a['metrics'], b['metrics']
    if 'setup_ns' not in left or left.keys() != right.keys():
        return False
    if any(left[k]['key'] != right[k]['key'] for k in left):
        return False
    delta = {k: (left[k]['value']-right[k]['value']) * (-1 if k.endswith('_ns') else 1)
             for k in left}
    return (all(v >= 0 for v in delta.values()) and delta['setup_ns'] > 0
            and any(delta.get(k, 0) > 0 for k in ('area_um2', 'overflow', 'drc', 'wirelength_um')))


def prune(rows):
    active = [row for row in rows if row['status'] == 'running' and len(row['history']) >= 2]
    for row in active:
        for peer in active:
            if peer is row or peer['status'] != 'running':
                continue
            if all(_worse(row['history'][i], peer['history'][i]) for i in (-2, -1)):
                row.update(status='pruned', dominated_by=peer['id'],
                           evidence_stages=[step['stage'] for step in row['history'][-2:]])
                break


class RoutePatrol:
    """Stop a stalled detailed router only against a live or successful peer."""

    def __init__(self, active, shared_cts):
        self.lock = Lock()
        self.shared_cts = shared_cts
        self.timing = {r['id']: r['history'][-1] if r['history'] else {} for r in active}
        self.windows = {}
        self.excluded = set()
        self.last = {}

    def compatible(self, candidate, peer):
        if self.shared_cts:
            return True
        a, b = self.timing[candidate], self.timing[peer]
        if a.get('stage') != 'cts' or b.get('stage') != 'cts' or not a.get('corner') or a['corner'] != b.get('corner'):
            return False
        for key in ('setup_ns', 'hold_ns'):
            x, y = a['metrics'].get(key), b['metrics'].get(key)
            if not x and not y and key == 'hold_ns':
                continue
            if not x or not y or x['key'] != y['key'] or x['value'] > y['value']:
                return False
        return True

    def exclude(self, name):
        with self.lock:
            self.excluded.add(name)
            self.windows.pop(name, None)

    @staticmethod
    def _stamp(log):
        info = log.stat()
        return info.st_ino, info.st_size, info.st_mtime_ns

    def observe(self, log, *, finished=False):
        name = log.parent.name
        now = time.monotonic()
        if not finished and now-self.last.get(name, -POLL_SECONDS) < POLL_SECONDS:
            return
        self.last[name] = now
        try:
            stamp = self._stamp(log)
            with log.open('rb') as stream:
                data = stream.read(MAX_LOG_BYTES + 1)
            if len(data) > MAX_LOG_BYTES:
                self.exclude(name)
                return
            if stamp != self._stamp(log):
                return
        except OSError:
            return

        text = data.decode(errors='replace')
        # A new round starts before its first complete violations table exists.
        starts = [int(i) for i in ITERATION_START.findall(text)]
        if any(b <= a for a, b in zip(starts, starts[1:])):
            self.exclude(name)
            return
        rows = iterations(text[:text.rfind('\n')+1])
        samples = {r['iteration']: r['violations'] for r in rows[-32:]}
        with self.lock:
            if name in self.excluded:
                return
            prior = self.windows.get(name)
            if prior and (stamp[0] != prior[1][0] or stamp[1] < prior[1][1]):
                self.excluded.add(name)
                self.windows.pop(name)
                return
            self.windows[name] = (log, stamp, samples)
            if finished:
                return
            last = list(samples)[-WINDOW:]
            if len(last) < WINDOW or last[-1]-last[0] != WINDOW-1:
                return
            current = [samples[i] for i in last]
            if any(a > b for a, b in zip(current, current[1:])):
                return
            for peer, (other_log, other_stamp, other) in self.windows.items():
                if peer == name or peer in self.excluded or not self.compatible(name, peer):
                    continue
                if not all(i in other and samples[i] > other[i] for i in last):
                    continue
                # The peer may have restarted between polling intervals.
                try:
                    if self._stamp(other_log) != other_stamp or self._stamp(log) != stamp:
                        continue
                except OSError:
                    continue
                self.excluded.add(name)
                return dict(failure_category='exploration_pruned', dominated_by=peer,
                            reason='Stalled detailed routing with more violations than peer',
                            comparison=dict(round=1, iterations=last, violations=current,
                                            peer_violations=[other[i] for i in last]))
