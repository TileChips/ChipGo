# ChipGO v0.1.1 validation scope

<!-- chipgo-channel: public -->

- **Engine** — Unit tests cover overloaded clock leaves, supply connectivity, placement displacement and checkpoint selection. The pinned OpenROAD image accepted a valid pre-route hook and rejected an absent driver.
- **Remote execution** — An isolated OpenSSH target exercised interrupted downloads, timeout receipts and interactive layout transfer. Separate Linux tests covered Docker execution and SRAM connectivity.
- **Desktop** — Tests cover evidence ownership, large-file pagination, receipt rotation and background refresh. The macOS workbench test used isolated profiles in English and Chinese.

These checks do not establish timing or physical closure for every design. The release does not change the frozen RTL, constraints or process design kits.

The macOS app uses an ad hoc signature and has no Apple notarization. Windows and Ubuntu installers have no platform signatures. ChipGO verifies the signed installer inventory and download hashes.

[Installer verification](RELEASING.md) · [Changelog](CHANGELOG.md)
