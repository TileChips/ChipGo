"""Refresh offline reference tables using only the local, locked ChipGO images."""
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "engine/chipgo_engine"))
from toolchain import LOCK, OPENROAD, YOSYS, KLAYOUT
CATALOG = ROOT / "toolchain/chipgo-manuals.json"


def run(program, *args, sim=False, stdin=None, allowed=(0,)):
    image = LOCK["simulation_image_id" if sim else "image_id"]
    result = subprocess.run(
        ["docker", "run", "--rm", "-i", "--pull=never", "--platform", LOCK["architecture"],
         "--network", "none", "-e", "QT_QPA_PLATFORM=offscreen",
         "--entrypoint", program, image, *args], text=True, input=stdin or "",
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120,
    )
    if result.returncode not in allowed:
        raise RuntimeError(result.stderr[-1000:])
    return result.stdout or result.stderr


def commands(program):
    path = OPENROAD if program == "openroad" else str(Path(OPENROAD).with_name(program))
    lines = run(path, "-no_init", "-no_splash", stdin="help\nexit\n").splitlines()
    result = {}
    last = None
    for line in lines:
        if re.match(r"^[a-z][a-z0-9_]*(?:\s|$)", line):
            last = line.split()[0]
            result[last] = line.strip()
        elif last and line.startswith("   "):
            result[last] += " " + line.strip()
    return result


def main():
    data = json.loads(CATALOG.read_text(encoding="utf-8"))
    docs = {d["id"]: d for d in data["documents"]}
    for doc in docs.values():
        doc["sections"] = [s for s in doc["sections"] if not s["id"].startswith("ref-")]
    image = LOCK["image_id"].removeprefix("sha256:")[:12]
    docs["orfs"]["version"] = LOCK["image"].split("@")[0]+" · " + image
    docs["yosys"]["version"] = run(YOSYS, "-V").split()[1] + " · " + image
    docs["openroad"]["version"] = run(OPENROAD, "-version").strip()
    docs["opensta"]["version"] = run(str(Path(OPENROAD).with_name("sta")), "-version").strip() + " · " + image
    for key, binary, flag, prefix in (("icarus", "iverilog", "-V", "Icarus Verilog version"),
                                      ("verilator", "verilator", "--version", "Verilator")):
        version = re.match(re.escape(prefix) + r" (\d+\.\d+)\b", run(binary, flag, sim=True))
        if not version:
            raise ValueError("Unrecognized version from " + binary)
        docs[key]["version"] = version[1]
    klayout_lock = json.loads((ROOT / "engine/chipgo_engine/lvs/klayout-lock.json").read_text())
    docs["klayout"]["version"] = run(KLAYOUT, "-v").split()[1] + " · ChipGO LVS " + klayout_lock["version"]

    def reference(doc, key, zh, en, rows):
        if not rows:
            raise ValueError("Empty reference: " + doc)
        body = "\n".join(rows)
        docs[doc]["sections"].append({"id": "ref-" + key, "title": {"zh": zh, "en": en},
                                      "text": {"zh": body, "en": body}})

    def table(doc, zh, en, mapping):
        keys = sorted(mapping)
        for start in range(0, len(keys), 40):
            group = keys[start:start + 40]
            label = group[0] + " … " + group[-1]
            reference(doc, str(start), zh + " · " + label, en + " · " + label,
                      [mapping[k] for k in group])

    sta = commands("sta")
    road = commands("openroad")
    if not {"report_checks", "read_vcd"} <= sta.keys() or "global_placement" not in road:
        raise ValueError("Unrecognized OpenROAD or OpenSTA help")
    table("opensta", "命令", "Commands", sta)
    table("openroad", "命令", "Commands", {k: v for k, v in road.items() if k not in sta})
    variables = json.loads(run("python3", "-c", "import json,yaml; print(json.dumps(yaml.safe_load(open("
                               + repr(LOCK["root"] + "/flow/scripts/variables.yaml") + "))))", sim=True))
    table("orfs", "变量", "Variables", {
        k: k + ("  |  default=" + json.dumps(v["default"], ensure_ascii=False) if "default" in v else "") +
        ("  |  stages=" + ", ".join(v["stages"]) if v.get("stages") else "") +
        "\n" + str(v.get("description") or "").strip() + "\n" for k, v in variables.items()
    })
    reference("orfs", "license", "ORFS 变量表来源与许可", "ORFS variable reference attribution",
              ["flow/scripts/variables.yaml", run("cat", LOCK["root"] + "/LICENSE_BUILD_RUN_SCRIPTS")])
    for cmd in ("read_verilog", "hierarchy", "synth", "dfflibmap", "abc", "check", "stat", "write_verilog"):
        output = run(YOSYS, "-Q", "-T", "-p", "help " + cmd)
        options = [x.strip() for x in output.splitlines() if re.match(r"^    (?:" + cmd + r"\b|-\S)", x)]
        reference("yosys", cmd.replace("_", "-"), cmd, cmd, options)
    for program in ("iverilog", "vvp", "klayout"):
        output = run(program, "-h", sim=True, allowed=(0, 1))
        if program == "iverilog":
            rows = output[output.index("Usage:"):].split("\n\n", 1)[0].splitlines()
        else:
            rows = [re.split(r"\s{2,}", line.strip(), maxsplit=1)[0] for line in output.splitlines()
                    if line.lstrip().startswith("-")]
        reference("klayout" if program == "klayout" else "icarus", program,
                  program + " 参数", program + " options", rows)
    perl = run("sh", "-ec", 'cat "$(command -v verilator)"', sim=True)
    flags = sorted(set(re.findall(r"^\s+(--[a-z][\w-]*(?:\s+<[^>\n]+>)?)", perl, re.M)))
    reference("verilator", "options", "驱动参数", "Driver options", flags)
    data["toolchain"] = {k: LOCK[k] for k in ("image_id", "simulation_image_id")}
    CATALOG.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
