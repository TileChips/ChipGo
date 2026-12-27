# EDA environment

All three ChipGO v0.1.0 desktop targets use the same digest-pinned ORFS implementation and simulation images. The default flow uses Nangate45 typical with FreePDK45 rules and includes Yosys, OpenROAD, OpenSTA, KLayout, Icarus Verilog, and Verilator. [Flows and process libraries](FLOW_ADAPTERS.md)

[Select an ORFS toolchain per project](TOOLCHAIN_PROFILES.md)

## Installation and environment check

After installing the desktop app, open it online and follow the prompts for its managed environment. Use **Workbench → Configuration → Runtime environment check** to verify the tool images and verification components, then set your model provider and credentials in Settings. All three targets can run the bundled PicoRV32 example or open your own project. The example lives in `workspaces/PicoRV32` under each platform's app profile. [Installation steps](../../README.md#installation) · [Installers and checksums](VALIDATION-0.1.0.md)

ChipGO runs Linux amd64 containers through local Docker. On macOS and Windows it uses the Linux backend managed by Docker Desktop. ChipGO no longer provisions a separate Lima instance or WSL distribution. Docker Desktop still requires virtualization and may prompt for license acceptance and system permissions. Only the trusted controller receives the Docker socket. Use trusted builds and allow Docker to share the application data and project directories.

### Local container lifecycle

ChipGO starts containers on demand. Short checks for the same engine can share a controller. During consecutive implementation stages, a typical local ORFS job uses one controller and one tool container. The worker belongs to one attempt. It shuts down on completion, failure or idle timeout.

Projects, retries, user commands and independent verification remain isolated. Simulation, signoff and layout export can start additional short-lived containers. If Docker cannot reuse a worker, ChipGO can start a fresh container for the next stage. The layout panel loads previews on demand and fetches geometry for interactive inspection or object lookup.

<a name="windows-local-eda"></a>

### Windows 11 x64

- **Install.** Verify and run the online EXE, then open the app from the Start menu. An EXE without an Authenticode signature can show an unknown publisher.
- **First launch.** ChipGO detects Docker Desktop, installs it if needed and starts it. Use Linux containers, complete the permission prompts and reopen ChipGO after any requested restart.
- **Execution and projects.** Use a local drive path accessible to Docker Desktop.

<a name="ubuntu-local-eda"></a>

### Ubuntu 26.04 LTS Desktop x64

- **Install.** Verify and install the online DEB with APT, then open the app from the application menu. APT prompts for installation authorization.
- **First launch.** ChipGO uses local Docker when available. Otherwise, approve the dependencies for automatic rootless Docker setup.
- **Execution and projects.** Use a local project directory with read and write access.

<a name="macos-manual-eda"></a>
<a name="macos-local-eda"></a>

### macOS Apple Silicon

- **Install.** Verify and open the DMG, drag the app to Applications, and open it there. The app bundle is ad hoc signed. Follow any macOS approval prompt. [Apple's app-opening guide](https://support.apple.com/en-us/102445)
- **First launch.** ChipGO detects, installs or starts Docker Desktop, then pulls and verifies the pinned tool images. Complete the first-run prompts.
- **Execution and projects.** Choose a directory shared with Docker Desktop, such as `~/ChipGO-Projects`.

## Source builds and unmanaged toolchains

Source development uses Node.js 24.24.0 and Python 3.11+. Run `npm run toolchain:check` in `desktop/` to prepare and verify Docker. For an unmanaged Linux host, check the images manually from the repository root.

To package both targets on Windows 11 x64, install Git, Node.js 24.24.0, Python and Docker Desktop with Linux containers. In PowerShell at the repository root, run `./desktop/scripts/build-windows-ubuntu.ps1`. It builds the current HEAD on Windows and in an isolated Ubuntu 26.04 container. Both packages stay in a new `desktop/.runtime/release-*/installers/` directory. Nothing is uploaded.

```bash
docker pull --platform linux/amd64 docker.io/ericyexuanzhe/chipgo-toolchain@sha256:ee88641037a1c8e3403203bdca2b6256bf44a7957fa26719c8463ba638d76f9d
docker pull --platform linux/amd64 docker.io/ericyexuanzhe/chipgo-toolchain@sha256:155a324ef9cbf030c0eaa8aa6fdbf0c212df0bc10dabdcdb4e3703161a68fb19
docker tag docker.io/ericyexuanzhe/chipgo-toolchain@sha256:155a324ef9cbf030c0eaa8aa6fdbf0c212df0bc10dabdcdb4e3703161a68fb19 chipgo/orfs-simulation:v2
python3 engine/chipgo_engine/doctor.py --managed-setup
```

The simulation image includes Verilator 5.040 for timed HDL and C++ testbenches, plus Icarus Verilog and vvp 13.0. Use the published digest for a matching runtime. A local build from `toolchain/simulation.Dockerfile` can produce a different digest.

An unmanaged environment needs the pinned KLayout build for independent LVS. Set `CHIPGO_KLAYOUT_ROOT` to the verified bundle when it is installed outside the runner's default location. Use `eda_preflight` to check the selected execution environment. [KLayout build](../../toolchain/klayout/README.md) · [Local API](AGENT_API.md) · [SSH backend](SSH_BACKEND.md)

## Acceptance and deliverables

After confirming the task, submit an implementation config or the RTL, clock, and SDC. Set both `DIE_AREA` and `CORE_AREA` for an explicit floorplan. The flow delivers GDSII, DEF, ODB, a netlist, SDC, and SPEF. Independent acceptance checks file identity, the top interface, applied constraints, timing, routing DRC, GDS DRC, and LVS. Functional and physical acceptance also runs RTL and post-route gate-level simulation against the frozen testbench.

LVS builds the reference CDL from the sealed ODB and pinned library, then checks top-level and circuit matches in the KLayout comparison database. The Nangate45 FreePDK45 results cover research verification. Manufacturing signoff requires the target foundry's approved flow. [Acceptance policy](REPAIR_POLICY.md)
