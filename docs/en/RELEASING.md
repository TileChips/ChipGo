# ChipGO installer verification and upgrades

Download [ChipGO v0.1.0](https://github.com/TileChips/ChipGO/releases/tag/v0.1.0) for Ubuntu 26.04 LTS Desktop x64, macOS on Apple Silicon, or Windows 11 x64.

## Verify downloads

Each release lists only the three installers. GitHub displays their digests in the Assets section. The signed inventory stays in the release notes.

| Platform | Manual SHA-256 check | What to compare |
| --- | --- | --- |
| Windows 11 x64 | `Get-FileHash -Algorithm SHA256 -LiteralPath <installer>` | GitHub digest for the EXE under Assets |
| Ubuntu 26.04 LTS Desktop x64 | `sha256sum <installer>` | GitHub digest for the DEB under Assets |
| macOS Apple Silicon | `shasum -a 256 <installer>` | GitHub digest for the DMG under Assets |

All three one-line installers verify the Ed25519 signature on the manifest embedded in the release notes and check the installer size and SHA-256. macOS also checks the app bundle signature. First-time toolchain setup verifies the signed bootstrap components and pinned image digests. [Installer and qualification record](VALIDATION-0.1.0.md)

## Upgrade and qualification

Finish active runs and back up projects, sessions, and reports. On Windows, run the installer against the registered installation. On Ubuntu, upgrade through APT. On macOS, quit the app, then rerun the one-line installer or replace the bundle in Applications.

On each platform, run the environment check after upgrading and confirm that saved projects and sessions still open. For contributions that affect installation or upgrades, record the target platform, observed results, and any limits of verification. [EDA environment](EDA_ENVIRONMENT.md) · [Contributing](../CONTRIBUTING.md)

The candidate version comes from `desktop/package.json`. Keep `publishedVersion` in `desktop/src/runtime/release-series.json` and the manual installer links in both READMEs on the published version until the new downloads have been verified. The toolchain and its signed manifest have independent versions.

## Preparing a new release

Export a reviewed commit with `node desktop/scripts/export-reviewed-source.mjs <commit> <output.tar>`. Create the corresponding public tag only in the organization repository. Check branding authorization, maintainer identity and registry ownership before release. The macOS app is ad hoc signed and has no Apple notarization. Windows and Ubuntu installers use the signed release manifest for verification.

The one-line commands fetch the installer scripts from `main`. Each script pins the downloader to a specific commit and checks its SHA-256 digest before it looks up the latest stable release. The scripts download and verify a temporary Node.js runtime if needed. If the GitHub API returns 403 or 429, the downloader fetches the signed manifest from the latest release page and still verifies the signature, size, and SHA-256. Before execution, compare downloads with the [bootstrap digests](../../toolchain/bootstrap.sha256) from a trusted source snapshot, using the LF line endings stored in Git.

## Maintaining installers

`install.sh` and `install.ps1` install signed releases. Use `npm run setup` for a source checkout. Packaging downloads and verifies CPython against the [platform lock](../../desktop/src/runtime/python-lock.json). Verify the interpreter and engine on the target platform after signing. Before release, [publish and verify the EDA image](../../toolchain/README.md#maintain-the-release) and check anonymous access to the Ubuntu bootstrap layers.

Set `CHIPGO_PRIVATE_REPOSITORY` to the review repository in `owner/repository` form for local publication. For collaborator builds from the public repository, set the same Actions variable. The workflow injects the update source only in the build checkout. Public packages reference only the public repository.
