## ChipGO v0.1.0

ChipGO is a desktop agent for digital chip design. In the workbench, you can confirm the clock target, process, and permitted changes for an RTL project, run synthesis, place and route, and physical verification locally or over SSH, then trace critical paths from the layout to the corresponding reports.

### Highlights

- **Parallel design review.** The main agent can delegate read-only reviews of RTL, timing, physical verification, or power, performance, and area (PPA) to up to three agents. The main agent handles edits and acceptance.
- **Checkpoint-based optimization.** Start experiments from a verified checkpoint and compare timing, area, and power across runs before choosing a new design baseline.
- **Per-project toolchains.** Select an OpenROAD Flow Scripts (ORFS) toolchain for each project. Built-in flows support Nangate45, SKY130HD, and GF180MCU-C. The simulation environment includes Verilator 5.040 and Icarus Verilog 13.0.
- **Multi-macro SRAM verification.** Layout versus schematic (LVS) checks compare multiple SRAM masters in a single design and retain topology comparisons with the signoff artifacts.

### Installation and first run

ChipGO supports Apple Silicon Macs, Windows 11 x64, and Ubuntu 26.04 LTS Desktop x64. Follow the [installation guide](https://github.com/TileChips/ChipGO/blob/v0.1.0/README.md#installation) to run the one-line command, or download the installer for your platform and verify its SHA-256 digest.

The first launch requires an internet connection to set up the EDA toolchain. Run **Workbench → Configuration → Runtime environment check**. Once it passes, open the bundled PicoRV32 example.

### Signing and verification

The macOS app uses an ad hoc signature and has no Apple notarization. The Windows and Ubuntu installers have no platform signatures. Your system may display an unidentified publisher warning or block launch. The one-line installer verifies the Ed25519 signature on the release manifest, the file size, and the SHA-256 digest. See the [verification and test record](https://github.com/TileChips/ChipGO/blob/v0.1.0/docs/en/VALIDATION-0.1.0.md).
