## ChipGO v0.1.0

### What’s new

- **Projects and conversations.** ChipGO now uses DeepSeek Harness `0.4.0-alpha.1`. Reopen existing projects and continue conversations with ChipGO’s workbench, agent modes and tool permissions.
- **Desktop layout.** Settings navigation stays clear of the title at high zoom. The workbench has even margins in compact windows, and the collapsed sidebar highlights the active view.
- **Local EDA tools.** Windows, macOS and Ubuntu use the same pinned Linux images. ChipGO checks Docker on startup and supports both classic and containerd image stores. SSH execution remains available in the workbench.
- **Windows installation.** The installer now restores files that can be skipped when temporary extraction paths are too long.

### Installation and verification

Follow the [installation guide](https://github.com/TileChips/ChipGO/blob/main/README.md#installation). **If you already use v0.1.0**, save your work, back up your projects and sessions, quit ChipGO and rerun the installer. The version number is unchanged, so the app won’t prompt for an update.

The one-line installer verifies the signed release manifest and the package’s size and SHA-256 digest. The macOS app uses an ad hoc signature and has no Apple notarization. Windows and Ubuntu packages have no platform signature.
