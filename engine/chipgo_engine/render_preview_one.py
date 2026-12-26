"""Render the optional KLayout layout thumbnail for one existing run attempt.

Run in the Linux tool environment from engine/chipgo_engine
    python3 render_preview_one.py <run_dir> <attempt-dir-name>

The render itself uses the same pinned image, mounts and resource policy as the flow's
preview step. The PNG is written to <attempt>/layout.png and is NOT part of acceptance.
"""
import json
import re
import sys
from pathlib import Path

from layout_preview import render_preview


def progress(phase):
    print(json.dumps({'layout_progress': phase}), flush=True)


def main():
    run = Path(sys.argv[1]).resolve()
    attempt = sys.argv[2]
    try:
        work = (run / attempt).resolve()
        if work.parent != run or not re.fullmatch(r'attempt-\d+', work.name):
            raise ValueError('Invalid layout attempt')
        verdict_file = work / 'verdict.json'
        verdict = json.loads(verdict_file.read_text()) if verdict_file.is_file() else {}
        gds = verdict.get("artifacts", {}).get("gds", {}).get("path")
        if not gds:
            config = json.loads((work / 'input/config.json').read_text())
            top, pdk = config.get('DESIGN_NAME'), config.get('PDK')
            if all(isinstance(value, str) and re.fullmatch(r'[\w$.-]+', value) and value not in ('.', '..') for value in (top, pdk)):
                candidate = f'implementation/results/{pdk}/{top}/base/6_final.gds'
                if (work / candidate).is_file():
                    gds = candidate
        if not gds:
            raise ValueError('No GDS stream for this attempt')
        # Signoff starts this worker even in a headless run. The agent needs
        # paged instance bounds and per-layer capacities without opening the viewer.
        if (work / 'physical-evidence.json').is_file():
            try:
                from layout_view import prepare
                prepare(work)
            except (OSError, ValueError, RuntimeError) as error:
                print('OpenDB evidence unavailable: ' + str(error), file=sys.stderr)
        detail = render_preview(work, run.name, gds, progress=progress)
        print(json.dumps(detail))
        return 0 if detail['ok'] else 1
    except Exception as exc:  # resource policy / docker errors become one actionable line
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
