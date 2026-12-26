"""Rebase a VCD measurement window to t=0, preserving its initial signal values."""
from decimal import Decimal
from pathlib import Path
import re

UNIT_NS = dict(s=10**9, ms=10**6, us=1000, ns=1, ps=Decimal(".001"), fs=Decimal(".000001"))


def export_window(source: Path, dest: Path, log: str):
    def boundary(label):
        hits = re.findall(r"^VCD_WINDOW_" + label + r"_NS ([\d.]+)$", log, re.MULTILINE)
        if len(hits) > 1:
            raise ValueError("multiple capture windows")
        return Decimal(hits[0]) if hits else None

    start_ns, end_ns = boundary("START"), boundary("END")
    if start_ns is None:
        raise ValueError("testbench did not start its capture")
    with source.open() as inp, dest.open("w") as out:
        header = []
        for line in inp:
            header.append(line)
            if "$enddefinitions" in line:
                break
        text = "".join(header)
        match = re.search(r"\$timescale\s+(\d+)\s*(fs|ps|ns|us|ms|s)\s+\$end", text)
        if not match:
            raise ValueError("VCD timescale missing")
        tick = Decimal(match[1]) * UNIT_NS[match[2]]
        start = int(start_ns / tick)
        end = int(end_ns / tick) if end_ns is not None else None
        out.write(text)
        initial = {}
        opened = False
        timestamp = 0
        for line in inp:
            value = line.strip()
            if not value:
                continue
            if value.startswith("#"):
                timestamp = int(value[1:])
                if timestamp <= start:
                    continue
                if not opened:
                    out.write("#0\n$dumpvars\n")
                    out.writelines(initial.values())
                    out.write("$end\n")
                    opened = True
                if end is not None and timestamp >= end:
                    out.write(f"#{end-start}\n")
                    break
                out.write(f"#{timestamp-start}\n")
            elif value[0] in "01xXzZbBrRsS":
                if timestamp <= start:
                    key = value.split()[-1] if value[0] in "bBrRsS" else value[1:]
                    initial[key] = line
                else:
                    out.write(line)
        if not opened or not initial or (end is not None and timestamp < end):
            raise ValueError("capture interval missing from waveform")
        duration = (end if end is not None else timestamp) - start
        if duration <= 0:
            raise ValueError('Empty workload capture window')
        return {"capture_start_ns": float(start_ns), "duration_ns": float(duration*tick),
                "vcd_tick_ns": float(tick)}

