## ChipGO v0.1.1

### English

- **Remote runs.** ChipGO reconnects after SSH interruptions and checks saved stage receipts before resuming. Completed work can proceed to review without resubmitting the stage.
- **Physical repair.** For clock buffers already at maximum drive, ChipGO can suggest smaller sink clusters. Antenna isolation reports large placement shifts without rejecting a legal placement on distance alone.
- **Faster retries.** Tcl preflight no longer reruns clock tree synthesis or global routing. Hooks that need the completed stage run during that stage.
- **Workbench.** While the final layout downloads, you can inspect an available checkpoint. Project scans share background reads, and manual refresh still reads the latest files.
- **Project files and reports.** The agent can read large text files in pages, resolve absolute paths inside the project, and present verified reports by evidence ID.
