# EDA environment

All desktop targets use one digest-pinned Linux image. The default flow uses Nangate45 typical and FreePDK45 rules. [Flows and technologies](FLOW_ADAPTERS.md)

[Select an ORFS toolchain per project](TOOLCHAIN_PROFILES.md)

## Installation and environment check

After installing the desktop app, open it online and follow the prompts for its managed environment. Use **Workbench → Configuration → Runtime environment check** to verify the EDA image and verification components, then set your model provider and credentials in Settings. All three targets can run the bundled PicoRV32 example or open your own project. The example lives in `workspaces/PicoRV32` under each platform's app profile. [Installation steps](../../README.md#installation) · [Installers and checksums](VALIDATION-0.1.0.md)

### Local execution

The packaged engine uses bundled Python 3.12. Source builds use Python 3.11+ on PATH. Docker runs Yosys, OpenROAD, OpenSTA, KLayout, Verilator and Icarus Verilog inside Linux containers without access to the Docker socket. Share the application data and project directories with Docker.

The [Dockerfile](../../toolchain/Dockerfile) uses upstream ORFS tools and process libraries unchanged and adds the two simulators. Consecutive implementation stages can reuse a worker within an attempt. Simulation, independent acceptance and other projects can start isolated containers from the same image.

On first launch, choose **Pull from Docker Hub** or **Build locally**. Desktop pulls [chipgo/chipgo-toolchain](https://hub.docker.com/r/chipgo/chipgo-toolchain) by digest. The local build sends only the bundled Dockerfile and needs network access for upstream dependencies. Desktop remembers the verified choice. In General → Execution environment, schedule a new pull or local rebuild for the next launch. If setup fails, retry, switch sources or reopen the app to use the last verified image. You can also quit Desktop and start with `--choose-image`. On macOS use `open -a ChipGO --args --choose-image`. Automation can set `CHIPGO_EDA_IMAGE_SOURCE` to `pull` or `build`. An existing runtime manifest takes precedence.

Quick check reads Docker capacity and verifies the active image ID and platform without running a container. Full check probes the tools. The job limit and reserved memory apply to local EDA tasks. Save and restart after active jobs finish. Clear UI cache only affects browser caches for this profile. Projects, images and sessions are preserved.

From the source root, switch with `npm run runtime -- pull` or `npm run runtime -- build`. The command writes `desktop/.runtime/eda-runtime.json` after all three PDK checks pass. A missing or invalid selection stops setup. SSH targets have their own configuration. [Build and offline transfer](../../toolchain/README.md)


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
- **First launch.** ChipGO detects, installs or starts Docker Desktop, then prepares and verifies the tool image. Complete the first-run prompts.
- **Execution and projects.** Choose a directory shared with Docker Desktop, such as `~/ChipGO-Projects`.

## Source builds and unmanaged toolchains

Source builds require Node.js 24.24.0 and Python 3.11+. Run these commands from the repository root to prepare Docker and check all three PDKs.

To package both targets on Windows 11 x64, install Git, Node.js 24.24.0, Python and Docker Desktop with Linux containers. In PowerShell at the repository root, run `./desktop/scripts/build-windows-ubuntu.ps1`. It builds the current HEAD on Windows and in an isolated Ubuntu 26.04 container. Both packages stay in a new `desktop/.runtime/release-*/installers/` directory. Nothing is uploaded.

```bash
npm run setup
npm run doctor
```

[Local API](AGENT_API.md) · [SSH backend](SSH_BACKEND.md)

## Acceptance and deliverables

After confirming the task, submit an implementation config or the RTL, clock, and SDC. Set both `DIE_AREA` and `CORE_AREA` for an explicit floorplan. The flow delivers GDSII, DEF, ODB, a netlist, SDC, and SPEF. Independent acceptance checks file identity, the top interface, applied constraints, timing, routing DRC, GDS DRC, and LVS. Functional and physical acceptance also runs RTL and post-route gate-level simulation against the frozen testbench.

LVS builds the reference CDL from the sealed ODB and pinned library, then checks top-level and circuit matches in the KLayout comparison database. The Nangate45 FreePDK45 results cover research verification. Manufacturing signoff requires the target foundry's approved flow. [Acceptance policy](REPAIR_POLICY.md)
