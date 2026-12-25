# Current release

## ChipGO v0.1.0

### Desktop packages

| Platform | Installer | First-launch setup |
| --- | --- | --- |
| Windows 11 x64 | `ChipGO-0.1.0-windows-x64-online.exe` | Configures managed WSL2, downloads the pinned toolchain, and verifies it |
| Ubuntu 26.04 LTS Desktop x64 | `ChipGO-0.1.0-linux-x64-online.deb` | Configures rootless Docker, downloads the pinned toolchain, and verifies it |
| macOS Apple Silicon | `ChipGO-0.1.0-macOS-arm64.dmg` | Configures Lima and Rosetta, downloads the pinned toolchain, and verifies it |

The installation guide provides one-line commands and manual installation steps for all three targets. The release page provides each package, with integrity and qualification details in the linked record. [Installation](../../README.md#installation) · [Packages and qualification](VALIDATION-0.1.0.md)

### Design and verification

- Delegate read-only timing, physical verification, RTL, and PPA analysis to up to three agents. The main agent controls changes and acceptance.
- Compare optimization experiments from verified checkpoints. Registered flow adapters can expose parameters, reports, and layout views.
- Select an ORFS toolchain per project. The bundled simulator now uses Verilator 5.040 and Icarus Verilog 13.0.
- Compare multiple SRAM masters in LVS and preserve topology evidence with signoff artifacts.
- After the new environment passes Doctor, the desktop removes superseded managed images. Busy images are retried on a later launch.
