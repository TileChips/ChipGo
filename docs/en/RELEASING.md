# Installer verification and upgrades

[Install Desktop](../../README.md#installation) · [Release notes](RELEASE_NOTES.md) · [Validation scope](VALIDATION-0.1.1.md)

## Verify downloads

Download the installer from [GitHub Releases](https://github.com/TileChips/ChipGO/releases/latest). Replace the example filename below with the downloaded name. Compare the result with the SHA-256 digest for that asset. Stop if the digests differ.

| Platform | Checksum command |
| --- | --- |
| macOS on Apple Silicon | `shasum -a 256 ChipGO.dmg` |
| Ubuntu 26.04 LTS Desktop x64 | `sha256sum ChipGO.deb` |
| Windows 11 x64 (PowerShell) | `Get-FileHash -Algorithm SHA256 -LiteralPath .\ChipGO.exe` |

The one-line installers verify the downloader, the Ed25519 signature on the manifest embedded in the release notes, the installer size and its SHA-256. macOS also checks the app signature. Consult the [bootstrap digests](../../toolchain/bootstrap.sha256) in a trusted checkout.

## Upgrade

Finish active tasks, back up projects, sessions and reports, and quit the app. Rerun the installer or replace the application at its existing location. Run the [full environment check](EDA_ENVIRONMENT.md) and open saved projects and sessions. Keep source and installed profiles separate.

If a conversation belongs to an earlier EDA installation, the Workbench keeps its original run records available for viewing. Start a new conversation in the same project to run tools with the current engine. Keep the previous engine directory so ChipGO can verify those records.

## Release requirements

1. Align the lockfile, changelog, release notes and validation record in both languages with the [Desktop version](../../desktop/package.json). The [release checks](../../desktop/scripts/release-source.mjs) enforce the version and channel. Keep `publishedVersion` and the manual links on verified public downloads. [Image releases](../../toolchain/README.md#maintain-the-release) have their own version.
2. Public sources must match the Git tree of the approved, merged review. Set `CHIPGO_PRIVATE_REPOSITORY` to the review repository. For encrypted collaborator builds, store it as an Actions secret so GitHub masks the name in logs. The secret takes precedence over the repository variable. Export the reviewed commit from the root with `node desktop/scripts/export-reviewed-source.mjs <commit> <output.tar>`. The release tag must identify the release commit.
3. Verify installation, upgrades, component compatibility, session recovery and EDA diagnostics on each target platform. For public macOS builds, run `npm run dist:macos:release` from `desktop/` on an Apple Silicon signing host with `CSC_NAME` and Apple notarization credentials. Use `npm run dist:macos:arm64` only for local tests.
4. The [publisher](../../desktop/scripts/publish-local.mjs) verifies the installers, signed inventory and registry. Public and collaborator releases attach only the EXE, DEB and DMG. Embed the signed inventory in the release notes. Keep internal reports and signing keys in the release environment.
