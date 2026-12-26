# Select an ORFS toolchain per project

Projects use the application’s reserved `bundled` profile by default. Multiple images can coexist on one execution host. The project selects a name. An operator controls image identities, paths and version requirements outside the project. Custom flow adapters keep their separate registry.

For native script adapters, put a supported Python on the Host PATH before launching. The seven-stage Host API tests passed with Python 3.12. The system Python 3.9 on macOS cannot load the adapter type annotations. This setting is independent of the Python inside the ORFS image.

## Configure and check a profile

From `desktop/`, create a new registry from the default lock. Choose an absolute path. If a registry exists, add an entry under `profiles` instead.

```sh
export CHIPGO_TOOLCHAIN_REGISTRY="$HOME/chipgo-toolchains.json"
node - <<'JS'
const fs = require('node:fs');
const lab = require('./eda/orfs-lock.json');
delete lab.distribution;
fs.writeFileSync(process.env.CHIPGO_TOOLCHAIN_REGISTRY,
  JSON.stringify({schema: 1, profiles: {lab}}, null, 2), {flag: 'wx', mode: 0o600});
JS
npm run toolchain:check -- --registry "$CHIPGO_TOOLCHAIN_REGISTRY" --profile lab --flow orfs
```

The desktop process inherits this variable at launch. Its default is `eda-environment/toolchains.json` under the application data directory. On macOS the source build uses `~/Library/Application Support/ChipGO-Source`. You can also set the path in the source build’s `desktop/.env.source`.

1. Install both images in Docker on the execution host. On that Docker engine, run `docker image inspect REF --format '{{.Id}} {{.Os}}/{{.Architecture}} {{json .RepoDigests}}'`. Set `image` to a repository with `@sha256:…`, `simulation_image` to a tagged name, and `image_id` and `simulation_image_id` to the full local image IDs. Set their shared `architecture`. Registry digests and local IDs can differ. Execution uses immutable IDs and disables automatic pulls.
2. Adjust the fields below and repeat the check. Other built-in flows are `orfs-sky130hd` and `orfs-gf180`. For SSH add `--host ALIAS --root /absolute/path` and provision the images on that host.
3. Put `{"flowProfile":"orfs","toolchain":"lab"}` in `chipgo-flow.json` at the design project root. Start a new task. The selected runtime is probed before confirmation. New tasks freeze the selected configuration and digest. Editing the registry leaves confirmed tasks unchanged. Keep old images, PDK assets and LVS bundles available for existing tasks. Start a fresh task to switch versions and avoid reusing incompatible ODB files.

## Profile fields

| Field | Contract |
| --- | --- |
| `root`, `tools` | Required ORFS root in the container. Optional absolute paths under `tools` cover `environment`, `openroad`, `yosys` and `klayout`. The environment script must set `FLOW_HOME`. |
| `requires` | Optional version tokens for `openroad`, `yosys`, `klayout`, `verilator`, `iverilog`, `vvp`. Example `{"iverilog":"11.0","vvp":"11.0"}`. Simulator checks also compile and run a test. |
| `targets`, `scripts` | Map stages to Make targets, e.g. `{"placement":"place"}`. Script paths relative to `flow/` map original to native names for archiving and synthesis entry. The image Makefile must invoke its own upstream scripts correctly. |
| `reports`, `metricKeys` | Specify native JSON filenames for `route` and `finish`. Map full canonical fields to native keys, e.g. `{"finish__timing__setup__ws":"setup_slack"}`. Semantics and units must match. |
| `checkpoints` | Map checkpoint filenames from `engine/chipgo_engine/implementation-parameters.json` to unique native filenames with matching extensions. |
| `platformHashes` | For each changed PDK ID, provide the complete set of paths in `assetHashes` from `engine/chipgo_engine/platforms/<id>/lock.json` with independently verified SHA-256 values. |
| `lvsBundleSha256` | Optional SHA-256 of a native KLayout lock. Install `klayout-<digest>/klayout-lock.json` and its pinned files beside the existing KLayout directory. Native LVS and container KLayout are verified separately. |

Preflight checks image identity, technology files, Make targets, Tcl, OpenDB Python and simulators. Run design regressions after changing versions. Changes to flow topology, Tcl interfaces, database formats, report structure or units need adapter work and validation.

## Change the bundled release

Edit [orfs-lock.json](../../engine/chipgo_engine/orfs-lock.json). Its `distribution` section holds the runtime repository, optional `imageDigest` and `simulationDigest`, simulator build versions and source checksums. Release versions live in [release-series.json](../../desktop/src/runtime/release-series.json). From `desktop/`, run `npm run toolchain:sync` to regenerate cloud bootstrap and simulator Dockerfile sections and bootstrap checksums. Verify with `npm run toolchain:sync -- --check`. Follow the [toolchain instructions](../../toolchain/README.md) for signed distribution assets, the matching manual and platform qualification.
