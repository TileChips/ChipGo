"""Check the DUT clock in the rebased workload VCD before accepting activity."""
import math


def clock_activity(file, scope, clock, period_ns, tick_ns):
    stack = []
    clock_id = None
    previous = None
    rising = None
    intervals = 0
    pos = 0
    with file.open() as stream:
        for raw in stream:
            fields = raw.split()
            if not fields:
                continue
            if fields[0] == '$scope':
                stack.append(fields[2])
            elif fields[0] == '$upscope':
                stack.pop()
            elif fields[0] == '$var' and '/'.join(stack) == scope and fields[4] == clock:
                clock_id = fields[3]
            elif fields[0] == '$enddefinitions':
                break
        if clock_id is None:
            raise ValueError(f'Clock {scope}/{clock} missing from VCD')
        for raw in stream:
            token = raw.strip()
            if token.startswith('#'):
                pos = int(token[1:])
            elif token and token[1:] == clock_id:
                if token[0] == '1' and previous == '0':
                    if rising is not None:
                        measured = (pos-rising)*tick_ns
                        if not math.isclose(measured, period_ns, rel_tol=1e-7, abs_tol=tick_ns*0.501):
                            raise ValueError(f'VCD clock {measured} ns differs from SDC {period_ns} ns')
                        intervals += 1
                    rising = pos
                previous = token[0]
    if not intervals:
        raise ValueError('Power window must contain a complete DUT clock period')
    return dict(clock=clock, checked_periods=intervals, period_ns=period_ns)
