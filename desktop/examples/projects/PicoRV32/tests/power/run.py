"""Generate the PicoRV32 workload VCD using this ChipGO project."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile

from window import export_window

HERE = Path(__file__).resolve().parent
PROJECT = "PicoRV32"


def run(dest):
    design = HERE.parents[1]
    config = json.loads((design / "orfs.json").read_text(encoding="utf-8-sig"))

    def resolve(path):
        return str(design / path.removeprefix("dir::"))

    sources = [resolve(path) for path in config["VERILOG_FILES"]]
    includes = ["-I" + resolve(path) for path in config.get("VERILOG_INCLUDE_DIRS", [])]
    tb = HERE / "tb.sv"
    period = float(config["CLOCK_PERIOD"])
    rtl_flags = [f"-DPERIOD_NS={period}", "-I" + str(HERE), *includes]
    dest.mkdir(parents=True, exist_ok=True)
    (dest / "activity.json").write_text('{"status":"unverified"}\n')
    with tempfile.TemporaryDirectory() as temp, tempfile.TemporaryDirectory(dir=dest) as export:
        work = Path(temp)
        cmd = ["iverilog", "-g2012", "-s", "tb", "-o", "sim", *rtl_flags, *sources, str(tb)]
        execute = ["vvp", "sim"]
        with (dest / "simulation.log").open("w") as log:
            for args in (cmd, execute):
                result = subprocess.run(args, cwd=work, stdout=log, stderr=subprocess.STDOUT, timeout=1800)
                if result.returncode:
                    raise RuntimeError(f"{PROJECT}: see {log.name}")
        log = (dest / "simulation.log").read_text(errors="replace")
        if "WORKLOAD_PASS" not in log or "ERROR:" in log:
            raise RuntimeError(f"{PROJECT}: workload or memory initialization failed; see {dest}")
        vcd = Path(export) / "window.vcd"
        window = export_window(work / "power.vcd", vcd, log)
        scope = []
        dut_signals = set()
        clock_ids = set()
        dut_scope = None
        changes = set()
        known = {}
        first = last = None
        with vcd.open() as stream:
            for raw in stream:
                line = raw.strip()
                if line.startswith("$scope "):
                    scope.append(line.split()[2])
                elif line.startswith("$upscope"):
                    scope.pop()
                elif line.startswith("$var ") and "dut" in scope:
                    fields = line.split()
                    if fields[4].lower() not in ("clk", "clock", "io_aclk", "dla_core_clk", "dla_csb_clk"):
                        dut_signals.add(fields[3])
                    else:
                        clock_ids.add(fields[3])
                    if scope[-1] == "dut":
                        dut_scope = "/".join(scope)
                elif line.startswith("#"):
                    last = int(line[1:])
                    if first is None:
                        first = last
                elif line and line[0] in "01bB":
                    if line[0] in "bB":
                        value, key = line[1:].split()
                    else:
                        value, key = line[0], line[1:]
                    if key in dut_signals and set(value) <= {"0","1"}:
                        if key in known and known[key] != value:
                            changes.add(key)
                        known[key] = value
        changes -= clock_ids
        if not dut_scope or first is None or last <= first or len(changes) < 2:
            raise RuntimeError(f"{PROJECT}: missing DUT activity")
        meta = {"status": "pass", **window, "project": PROJECT, "top": config["DESIGN_NAME"], "scope": dut_scope,
                "clock_period_ns": period, "vcd_first_tick": first, "vcd_last_tick": last,
                "known_changing_nonclock_ids": len(changes), "vcd_bytes": vcd.stat().st_size}
        os.replace(vcd, dest / "power.vcd")
        (dest / "activity.json").write_text(json.dumps(meta, indent=2) + "\n")
        print(PROJECT, "PASS", dut_scope, meta["vcd_bytes"], flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=HERE / "out", help="output directory (default: alongside this runner)")
    args = parser.parse_args()
    run(args.out.resolve())
