## ChipGO v0.1.0

### What’s new

- **Startup.** The interactive particle wafer now follows the pointer during startup and on the chat home screen. It respects reduced motion preferences.
- **Windows and themes.** ChipGO waits for the Ubuntu window manager to restore a maximized window before resizing it. The glass highlight follows the active workbench tab when the language or zoom level changes.
- **Settings and credentials.** ChipGO checks secure storage before saving model settings. If a key cannot be saved securely, the previous settings stay in place and ChipGO explains how to recover. Windows retries brief file locks when saving preferences.
- **Installation.** PowerShell displays download progress using UTF-8. Ubuntu checks the user service manager before configuring rootless Docker and offers guidance if authorization is unavailable.
- **Workbench and verification.** Refreshing the workbench picks up the latest run unless you selected a specific one. ChipGO refreshes the session list when opening a new chat. On Linux, non-root equivalence checks use a private temporary directory on disk.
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
