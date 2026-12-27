# Current release

## ChipGO v0.1.1

- Pull a pinned image from Docker Hub or build locally from the included Dockerfile. Desktop reuses the image after verification.
- In General → Execution environment, inspect Docker resources and image identity, run quick or full checks, and adjust job and memory settings. Image changes take effect on the next launch.
- The desktop app bundles Python and omits redundant dependencies and debug files. The splash appears before component verification. The home screen animation pauses when idle and resumes on pointer input.

[Setup and checks](EDA_ENVIRONMENT.md) · [Qualification status](VALIDATION-0.1.1.md)

## ChipGO v0.1.0

- This build updates DeepSeek Harness to `0.4.0-alpha.1`. ChipGO keeps its project workbench, tool permissions and EDA workflows.
- The settings panel now fits smaller windows at high zoom. Project reopening supports both existing and updated workspace records.
- The Windows installer restores files that the initial extraction can miss in deeply nested folders.

### Desktop packages

| Platform | Installer | First-launch setup |
| --- | --- | --- |
| Windows 11 x64 | `ChipGO-0.1.0-windows-x64-online.exe` | Docker Desktop with Linux containers |
| Ubuntu 26.04 LTS Desktop x64 | `ChipGO-0.1.0-linux-x64-online.deb` | Local Docker or automatic rootless setup |
| macOS Apple Silicon | `ChipGO-0.1.0-macOS-arm64.dmg` | Docker Desktop with Linux containers |

The installation guide provides one-line commands and manual installation steps for all three targets. The release page provides each package, with integrity and qualification details in the linked record. [Installation](../../README.md#installation) · [Packages and qualification](VALIDATION-0.1.0.md)

### Design and verification

- Delegate read-only timing, physical verification, RTL, and PPA analysis to up to three agents. The main agent controls changes and acceptance.
- Compare optimization experiments from verified checkpoints. Registered flow adapters can expose parameters, reports, and layout views.
- Select an ORFS toolchain per project. The bundled simulator now uses Verilator 5.040 and Icarus Verilog 13.0.
- Compare multiple SRAM masters in LVS and preserve topology evidence with signoff artifacts.
- Docker image checks support classic and containerd image stores while verifying the pinned image identity.
