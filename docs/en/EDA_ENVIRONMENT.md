# EDA environment

All three ChipGO v0.1.0 desktop targets use the same digest-pinned ORFS implementation and simulation images. The default flow uses Nangate45 typical with FreePDK45 rules and includes Yosys, OpenROAD, OpenSTA, KLayout, Icarus Verilog, and Verilator. [Flows and process libraries](FLOW_ADAPTERS.md)

[Select an ORFS toolchain per project](TOOLCHAIN_PROFILES.md)

## Installation and environment check

After installing the desktop app, open it online and follow the prompts for its managed environment. Use **Workbench → Configuration → Runtime environment check** to verify the tool images and verification components, then set your model provider and credentials in Settings. All three targets can run the bundled PicoRV32 example or open your own project. The example lives in `workspaces/PicoRV32` under each platform's app profile. [Installation steps](../../README.md#installation) · [Installers and checksums](VALIDATION-0.1.0.md)

<a name="windows-local-eda"></a>

### Windows 11 x64

- **Install.** Verify and run the online EXE, then open the app from the Start menu. An EXE without an Authenticode signature can show an unknown publisher.
- **First launch.** Enable hardware virtualization. Follow the prompts to enable WSL2 and provision the managed distribution. Reopen the app after any requested restart.
- **Execution and projects.** EDA tools run in WSL2. Use a project directory on Windows that is accessible from the managed environment.

<a name="ubuntu-local-eda"></a>

### Ubuntu 26.04 LTS Desktop x64

- **Install.** Verify and install the online DEB with APT, then open the app from the application menu. APT prompts for installation authorization.
- **First launch.** Approve the system dependencies when prompted. The app starts a dedicated rootless Docker service for the desktop user and provisions the pinned toolchain.
- **Execution and projects.** EDA containers run through a dedicated per-user socket. Use a local project directory that the desktop user can read and write.

<a name="macos-manual-eda"></a>
<a name="macos-local-eda"></a>

### macOS Apple Silicon

- **Install.** Verify and open the DMG, drag the app to Applications, and open it there. The app bundle is ad hoc signed. Follow any macOS approval prompt. [Apple's app-opening guide](https://support.apple.com/en-us/102445)
- **First launch.** The app provisions Lima and its Ubuntu VM, runs Linux amd64 images through Rosetta, and runs doctor. The VM defaults to 12 GiB of RAM and a 72 GiB virtual disk. Restore connectivity and reopen the app to retry a failed download.
- **Execution and projects.** EDA containers run inside the VM. Use `~/ChipGO-Projects` or another project directory mounted in the guest.

## Source builds and unmanaged toolchains

Source development uses Node.js 24.24.0 and Python 3.11+. From the repository root, run these commands in an EDA environment that supports Linux amd64 containers. Use configured WSL2 on Windows, local Docker on Ubuntu, or a Linux VM or Docker environment with Linux amd64 support on macOS. Packaged apps use the managed setup above.

```bash
docker pull --platform linux/amd64 docker.io/ericyexuanzhe/chipmind-toolchain@sha256:ee88641037a1c8e3403203bdca2b6256bf44a7957fa26719c8463ba638d76f9d
docker pull --platform linux/amd64 docker.io/ericyexuanzhe/chipmind-toolchain@sha256:155a324ef9cbf030c0eaa8aa6fdbf0c212df0bc10dabdcdb4e3703161a68fb19
docker tag docker.io/ericyexuanzhe/chipmind-toolchain@sha256:155a324ef9cbf030c0eaa8aa6fdbf0c212df0bc10dabdcdb4e3703161a68fb19 chipmind/orfs-simulation:v2
python3 desktop/eda/doctor.py --managed-setup
```

The simulation image includes Verilator 5.040 for timed HDL and C++ testbenches, plus Icarus Verilog and vvp 13.0. Use the published digest for a matching runtime. A local build from `toolchain/simulation.Dockerfile` can produce a different digest.

An unmanaged environment needs the pinned KLayout build for independent LVS. Set `CHIPGO_KLAYOUT_ROOT` to the verified bundle when it is installed outside the runner's default location. Use `eda_preflight` to check the selected execution environment. [KLayout build](../../toolchain/klayout/README.md) · [Local API](AGENT_API.md) · [SSH backend](SSH_BACKEND.md)

## Acceptance and deliverables

After confirming the task, submit an implementation config or the RTL, clock, and SDC. Set both `DIE_AREA` and `CORE_AREA` for an explicit floorplan. The flow delivers GDSII, DEF, ODB, a netlist, SDC, and SPEF. Independent acceptance checks file identity, the top interface, applied constraints, timing, routing DRC, GDS DRC, and LVS. Functional and physical acceptance also runs RTL and post-route gate-level simulation against the frozen testbench.

LVS builds the reference CDL from the sealed ODB and pinned library, then checks top-level and circuit matches in the KLayout comparison database. The Nangate45 FreePDK45 results cover research verification. Manufacturing signoff requires the target foundry's approved flow. [Acceptance policy](REPAIR_POLICY.md)
