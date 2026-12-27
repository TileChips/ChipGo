# ChipGO v0.1.1 validation scope

<!-- chipgo-channel: public -->

| Environment | Verified coverage |
| --- | --- |
| macOS on Apple Silicon | Isolated installation and launch, component and Python checks, bilingual settings and environment diagnostics |
| Docker Desktop, Linux amd64 | Digest-pinned pull, local build, reuse on restart and image switching |
| EDA | External project simulation, ORFS implementation and GDSII export |

The checks used a locally signed test DMG. Docker reused cached layers during the pull. Simulated tests covered an empty image store, network loss and a stopped Docker service.

This validation excludes Windows, Ubuntu, a full download on a clean system, online upgrades, Developer ID signing and Apple notarization.

[Installer verification](RELEASING.md) · [Changelog](CHANGELOG.md)
