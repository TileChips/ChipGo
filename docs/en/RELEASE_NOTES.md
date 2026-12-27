## ChipGO v0.1.0

### What’s new

- **Chat home.** ChipGO opens the composer when no chat is active. Messages, replies and the input adapt to the window width. The workbench remains available separately.
- **Prompt templates.** Built-in prompts are shorter in English and Chinese. Manage personal templates in Settings and review the draft before sending.
- **Execution and previews.** Local ORFS stages can reuse a container within a single attempt. Idle containers are removed automatically. Routing progress reads new log entries and layout previews load on demand.
- **Projects and conversations.** ChipGO now uses DeepSeek Harness `0.4.0-alpha.1`. Reopen existing projects and continue conversations with ChipGO’s workbench, agent modes and tool permissions.
- **Desktop layout.** Settings navigation stays clear of the title at high zoom. The workbench has even margins in compact windows, and the collapsed sidebar highlights the active view.
- **Local EDA tools.** Windows, macOS and Ubuntu use the same pinned Linux images. ChipGO checks Docker on startup and supports both classic and containerd image stores. SSH execution remains available in the workbench.
- **Windows installation.** The installer now restores files that can be skipped when temporary extraction paths are too long.

### Installation and verification

Follow the [installation guide](https://github.com/TileChips/ChipGO/blob/main/README.md#installation).

The one-line installer verifies the signed release manifest and the package’s size and SHA-256 digest. The macOS app uses an ad hoc signature and has no Apple notarization. Windows and Ubuntu packages have no platform signature.
