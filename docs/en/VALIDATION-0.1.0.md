# ChipGO v0.1.0 qualification

<!-- chipgo-channel: public -->

| Platform | Installer | First-launch environment |
| --- | --- | --- |
| Windows 11 x64 | `ChipGO-0.1.0-windows-x64-online.exe` | Docker Desktop (original EXE uses WSL2) |
| Ubuntu 26.04 LTS Desktop x64 | `ChipGO-0.1.0-linux-x64-online.deb` | Rootless Docker |
| macOS (Apple Silicon) | `ChipGO-0.1.0-macOS-arm64.dmg` | Docker Desktop |

### File verification

The [release page](https://github.com/TileChips/ChipGO/releases/tag/v0.1.0) shows the digest beside each installer under Assets. The one-line installer verifies the release manifest with a dedicated v0.1.0 Ed25519 public key, then checks the installer size and SHA-256 digest. Toolchain components have a separate signed manifest. The macOS app is ad hoc signed without Apple notarization. The Windows and Ubuntu installers have no platform signatures.

### Test coverage

The macOS and Linux environments together covered 300 engine tests. All 73 applicable macOS UI tests, 39 Docker integration tests, and four backend tests passed. End-to-end runs covered Nangate45, SKY130HD, GF180MCU-C, and SSH execution. These source regression results do not cover clean-device installation or cross-version upgrades on the three platforms.
