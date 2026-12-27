# Select an ORFS toolchain per project

Projects use the application’s reserved `bundled` profile by default. Multiple images can coexist on one execution host. The project selects a name. An operator controls image identities, paths and version requirements outside the project. Custom flow adapters keep their separate registry.

Put Python 3.11 or later on the host PATH before launching. ORFS manages Python inside the image.

## Configure and check a profile

This example assumes the published image pinned in the lock is already available locally. Run the commands from `desktop/` to read its local ID and create a registry. Choose an absolute path. If a registry exists, add an entry under `profiles` instead.

```sh
export CHIPGO_TOOLCHAIN_REGISTRY="$HOME/chipgo-toolchains.json"
node - <<'JS'
const fs = require('node:fs');
const {execFileSync} = require('node:child_process');
const {image, architecture, root} = require('../engine/chipgo_engine/orfs-lock.json');
const image_id = execFileSync('docker', ['image', 'inspect', image, '--format', '{{.Id}}'], {encoding: 'utf8'}).trim();
const lab = {image, image_id, architecture, root};
fs.writeFileSync(process.env.CHIPGO_TOOLCHAIN_REGISTRY,
  JSON.stringify({schema: 1, profiles: {lab}}, null, 2), {flag: 'wx', mode: 0o600});
JS
npm run toolchain:check -- --registry "$CHIPGO_TOOLCHAIN_REGISTRY" --profile lab --flow orfs
```

The desktop process inherits this variable at launch. Its default is `eda-environment/toolchains.json` under the application data directory. On macOS the source build uses `~/Library/Application Support/ChipGO-Source`. You can also set the path in the source build’s `desktop/.env.source`.

1. Install one image containing ORFS, KLayout and simulators on the execution host. Run `docker image inspect REF --format '{{.Id}} {{.Os}}/{{.Architecture}} {{json .RepoDigests}}'`. Set `image` to a repository reference with a digest, `image_id` to the full local ID and `architecture` to the reported platform.
2. Adjust the fields below and repeat the check. Other built-in flows are `orfs-sky130hd` and `orfs-gf180`. For SSH add `--host ALIAS --root /absolute/path` and provision the image on that host.
3. Put `{"flowProfile":"orfs","toolchain":"lab"}` in `chipgo-flow.json` at the design project root. Start a new task. The selected runtime is probed before confirmation. New tasks freeze the selected configuration and digest. Editing the registry leaves confirmed tasks unchanged. Start a fresh task to switch versions and avoid reusing incompatible ODB files.

## Profile fields

| Field | Contract |
| --- | --- |
| `root`, `tools` | Required ORFS root in the container. Optional absolute paths under `tools` cover `environment`, `openroad`, `yosys` and `klayout`. The environment script must set `FLOW_HOME`. |
| `requires` | Optional version tokens for `openroad`, `yosys`, `klayout`, `verilator`, `iverilog`, `vvp`. Example `{"iverilog":"11.0","vvp":"11.0"}`. Simulator checks also compile and run a test. |
| `targets`, `scripts` | Map stages to Make targets, e.g. `{"placement":"place"}`. Script paths relative to `flow/` map original to native names for archiving and synthesis entry. The image Makefile must invoke its own upstream scripts correctly. |
| `reports`, `metricKeys` | Specify native JSON filenames for `route` and `finish`. Map full canonical fields to native keys, e.g. `{"finish__timing__setup__ws":"setup_slack"}`. Semantics and units must match. |
| `checkpoints` | Map checkpoint filenames from `engine/chipgo_engine/implementation-parameters.json` to unique native filenames with matching extensions. |
| `platformHashes` | For each changed PDK ID, provide the complete set of paths in `assetHashes` from `engine/chipgo_engine/platforms/<id>/lock.json` with independently verified SHA-256 values. |

Preflight checks image identity, technology files, Make targets, Tcl, OpenDB Python and simulators. Run design regressions after changing versions. Changes to flow topology, Tcl interfaces, database formats, report structure or units need adapter work and validation.

## Change the bundled release

Edit [orfs-lock.json](../../engine/chipgo_engine/orfs-lock.json). The `build` section pins the ORFS base, simulator versions and source checksums. Run `npm run toolchain:sync` and `npm run toolchain:sync -- --check` from `desktop/`. Follow the [toolchain guide](../../toolchain/README.md) to update the image identity, manual and release assets.
