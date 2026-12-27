# EDA engine

The [Node runner](runner/) prepares execution inputs, pins a snapshot, supervises the Python process and records evidence. The [Python engine](chipgo_engine/) runs the selected physical flow and independent verification. The [inventory](runner/engine-inventory.json) controls which files travel with a release.

For the local CLI on Windows, macOS or Linux, run `node desktop/scripts/docker-engine.cjs doctor --tag local` from the repository root. The same entry point accepts `run` and `report`.

Run `npm run test:runner` for [portable Runner tests](tests/runner/) and `npm run test:engine` for Python tests. Registered script adapters hand delivery verification to [adapter_verification.py](chipgo_engine/adapter_verification.py). The local engine and SSH worker each need this module in their frozen source list. For toolchain-backed tests, see [development and testing](../docs/en/DEVELOPMENT_TOOLS.md). Local source runs keep their data under `desktop/eda/.runtime/`. Installed engines use a sealed copy with the same workspace layout.
