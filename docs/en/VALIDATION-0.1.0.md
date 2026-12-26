# ChipGO v0.1.0 qualification

<!-- chipgo-channel: public -->

| Platform | Installer | First-launch environment |
| --- | --- | --- |
| Windows 11 x64 | `ChipGO-0.1.0-windows-x64-online.exe` | Docker Desktop (Linux containers) |
| Ubuntu 26.04 LTS Desktop x64 | `ChipGO-0.1.0-linux-x64-online.deb` | Rootless Docker |
| macOS (Apple Silicon) | `ChipGO-0.1.0-macOS-arm64.dmg` | Docker Desktop |

## Upgrade and regression checks

- ChipGO remains at `0.1.0` and uses DeepSeek Harness `0.4.0-alpha.1`. Clean installs from the lockfile were checked against dependency versions, client adapter digests and the packaged runtime files.
- The macOS checks used isolated profiles for source, compatibility and 39 Docker integration tests. UI coverage included English and Chinese, light and dark themes, narrow drawers, sidebar animation, settings, projects, conversations, layout inspection and approvals.
- The previous build created two test projects with separate conversations. After the upgrade, checks covered project ownership, message history, a follow-up turn and both conversations after restart. A snapshot taken before the upgrade was used to check rollback.
- UI checks covered the empty chat home screen, bilingual prompts, personal templates across restarts, message widths, composer gradients and workbench layout.
- Linux container tests covered tool execution, memory limits, log parsing and physical verification. Three paired ORFS runs used the same Chip-Agent-Bench project, RTL, constraints and verification workload. Peak concurrent containers for one task fell from three to two. Timing metrics matched, DRC reported zero violations and LVS passed. These results apply only to the measured project and environment.
- Windows installer checks covered long paths, locked session files, conflicting backups and recovery markers. Upgrade and rollback tests used isolated data. Existing user profiles were left untouched.

## Downloads and verification

Get the installers from the [release page](https://github.com/TileChips/ChipGO/releases/tag/v0.1.0). The one-line installer verifies the Ed25519 signature on the embedded manifest and checks the package size and SHA-256 digest. The macOS app is ad hoc signed and has no Apple notarization. Windows and Ubuntu packages have no platform signature.

The macOS package was built locally. GitHub Actions built the Windows and Ubuntu installers. Windows and Linux CI checks do not cover installation and first launch on clean desktop machines.
