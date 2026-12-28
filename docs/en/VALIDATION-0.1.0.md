# ChipGO v0.1.0 validation scope

<!-- chipgo-channel: public -->

| Environment | Regression coverage |
| --- | --- |
| Design decisions | Isolated tests for checkpoint selection, parallel scheduling, conservative early stopping, matching routing evidence, path attribution and experiment recall |
| macOS on Apple Silicon | Desktop launch and restart, component verification, Docker setup and environment diagnostics |
| Windows x64 | Desktop UI, PDF text extraction, Linux paths in ORFS snapshots and execution through Docker Desktop |
| Ubuntu x64 | Desktop and DEB checks on hosted Linux runners, Docker execution and UI tests under WSL 2 |
| Workbench | English and Chinese, light and dark themes, zoom and sidebar transitions, session renaming, archiving and recovery |
| EDA | Icarus Verilog and Verilator simulation, seven ORFS stages and independent verification on Nangate45, SKY130 HD and GF180 |

Tests use isolated profiles. Linux coverage combines Ubuntu 26.04 runners and Ubuntu under WSL 2. It does not cover a clean install on a dedicated Ubuntu workstation. Docker may reuse cached image layers. Tests of an empty image store, network loss and a stopped Docker service use simulations.

The macOS app uses an ad hoc signature and has no Apple notarization. The Windows and Ubuntu installers have no platform signatures. The one-line installers verify the Ed25519 signature on the release manifest and check the size and SHA-256 digest of each download.

[Installer verification](RELEASING.md) · [Changelog](CHANGELOG.md)
