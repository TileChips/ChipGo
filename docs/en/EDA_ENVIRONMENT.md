# Local EDA environment

[Install Desktop](../../README.md#installation) · [Run from source](../../README.md#run-the-desktop-application-from-source) · [SSH execution](SSH_BACKEND.md)

Desktop bundles [Python 3.12](../../desktop/src/runtime/python-lock.json). Source builds use Python 3.11+ on the host. The host coordinates the flow. Yosys, OpenROAD, OpenSTA, KLayout, Verilator and Icarus Verilog run in isolated containers from one Linux image without a Docker socket mount.

## Platform requirements

| Platform | Setup |
| --- | --- |
| macOS on Apple Silicon | Use Linux containers in Docker Desktop. Complete the permission prompts and share the application data and project directories. The default image uses amd64 emulation. |
| Ubuntu 26.04 LTS Desktop x64 | Use local Docker or follow the packaged app’s prompts to install dependencies and set up rootless Docker. |
| Windows 11 x64 | Use Linux containers in Docker Desktop. Complete permission and restart prompts. Keep projects on a local drive accessible to Docker. |

## Chat during startup

You can type before ChipGO finishes loading. Enter queues a message for a new chat in your default workspace. Esc cancels the queue and keeps the draft. Messages wait for the verified chat service. Opening the app without typing restores your usual session.

ChipGO checks all application files on first launch, after an upgrade and when it detects changes. On later launches it can reuse a record protected by the operating system, check file metadata and verify essential startup files by content. If the record expires or secure storage is unavailable, ChipGO runs a full check.

Docker starts independently. You can review history and chat while the image is downloading. Local EDA tasks wait for a verified runtime. If preparation fails, choose **Retry** or run a full environment check in Settings.

## Select and check an image

1. ChipGO checks the platform and digest of the local image automatically. If no matching image is available, it pulls the pinned image from [Docker Hub](https://hub.docker.com/r/chipgo/chipgo-toolchain) and shows download progress. You can also request a local build from the bundled [Dockerfile](../../toolchain/Dockerfile).
2. Open **General → Execution environment**. The quick check reads Docker capacity, image ID and platform. The full check also runs tools. Run the full check before starting a design.
3. Finish active jobs before adjusting the job limit, reserving memory or scheduling a pull or rebuild. Save and restart. To reopen the image selector, quit and start with `--choose-image`.
4. If setup fails, check the Docker service, Linux container mode, free space and network. Retry or choose another source. A failed verification preserves the last verified record.

## Source and offline setups

Run `npm run setup` at the repository root. Choose `npm run setup -- --pull-image` or `npm run setup -- --build-image` to specify the initial source. Use the commands below to switch without reinstalling dependencies.

| Goal | Command |
| --- | --- |
| Pull the pinned image | `npm run runtime -- pull` |
| Build from the Dockerfile | `npm run runtime -- build` |
| Check the image and three technologies | `npm run runtime -- check` |
| Check the source environment and client | `npm run doctor` |

Image selection writes `desktop/.runtime/eda-runtime.json` after verification. An explicit `CHIPGO_RUNTIME_MANIFEST` must be an absolute path and takes precedence over interactive choices and `CHIPGO_EDA_IMAGE_SOURCE`. See [image management](../../toolchain/README.md) for mirrors, imports and offline transfers.

<a id="toolchain-profiles"></a>

## Select an ORFS toolchain per project

Projects use the application’s reserved `bundled` profile by default. Multiple images can coexist on one execution host. The project selects a name. An operator controls image identities, paths and version requirements outside the project. Custom flow adapters keep their separate registry.

### Configure and check a profile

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

### Profile fields

| Field | Contract |
| --- | --- |
| `root`, `tools` | Required ORFS root in the container. Optional absolute paths under `tools` cover `environment`, `openroad`, `yosys` and `klayout`. The environment script must set `FLOW_HOME`. |
| `requires` | Optional version tokens for `openroad`, `yosys`, `klayout`, `verilator`, `iverilog`, `vvp`. Example `{"iverilog":"13.0","vvp":"13.0"}`. Simulator checks also compile and run a test. |
| `targets`, `scripts` | Map stages to Make targets, e.g. `{"placement":"place"}`. Script paths relative to `flow/` map original to native names for archiving and synthesis entry. The image Makefile must invoke its own upstream scripts correctly. |
| `reports`, `metricKeys` | Specify native JSON filenames for `route` and `finish`. Map full canonical fields to native keys, e.g. `{"finish__timing__setup__ws":"setup_slack"}`. Semantics and units must match. |
| `checkpoints` | Map checkpoint filenames from `engine/chipgo_engine/implementation-parameters.json` to unique native filenames with matching extensions. |
| `platformHashes` | For each changed PDK ID, provide the complete set of paths in `assetHashes` from `engine/chipgo_engine/platforms/<id>/lock.json` with independently verified SHA-256 values. |

Preflight checks image identity, technology files, Make targets, Tcl, OpenDB Python and simulators. Run design regressions after changing versions. Changes to flow topology, Tcl interfaces, database formats, report structure or units need adapter work and validation.
