# EDA engine

The [Node runner](runner/) prepares execution inputs, pins a snapshot, supervises the Python process and records evidence. The [Python engine](chipgo_engine/) runs the selected physical flow and independent verification. The [inventory](runner/engine-inventory.json) controls which files travel with a release.

Run `npm run test:engine` from the root. For toolchain-backed tests, see [development and testing](../docs/en/DEVELOPMENT_TOOLS.md). Local source runs keep their data under `desktop/eda/.runtime/`. Installed engines use a sealed copy with the same workspace layout.
