# Changelog

## ChipGO v0.1.0

- **Project copies.** Native ORFS imports preserve RTL, SDC constraints, macro views and supporting files. Physical signoff can use the original configuration directly. Without a workload, ChipGO labels power as a vectorless estimate.
- **Platform checks.** Nangate45 skips LVS because it has no native deck. The verdict records a skipped check and a null result. SKY130HD and GF180 require a matching LVS result and run the comparison once KLayout DRC is clean.
- **Macro power and routing.** ChipGO checks the supply grid immediately after power planning. Failure reports identify the affected nets and macros when the database resolves them. Structured controls cover macro spacing, row halos, placement and routing layers.
- **Antenna and electrical repair.** ChipGO traces KLayout markers to input ports and hard macro outputs. Nangate45 supports batch isolation after clock tree synthesis and driver sizing against measured loads. Timing limits, electrical checks and DRC remain in effect.
- **Layout export.** The Nangate45 GDS export keeps placement blockages off via layers. KLayout DRC still checks the actual vias and routing.
- **Remote diagnosis.** ChipGO fetches small reports from SSH jobs on demand. When KLayout traces a spacing violation to a standard cell, the agent can propose excluding that cell, rerunning synthesis and repeating every signoff check.
- **SSH recovery.** Layouts and large artifacts download over separate connections. After reconnecting, ChipGO checks the remote receipt and notifies the agent so it can continue without resubmitting completed work.
- **Chat at launch.** Start typing while ChipGO checks the installation. Press Enter to queue a message for a new chat in your default workspace, or Esc to cancel it. Existing drafts stay in their own conversations.
- **Background setup.** Chat and history are available while Docker starts. ChipGO reuses a verified image or shows download progress. Local EDA tools wait for the environment check. If setup fails, retry without restarting ChipGO.
- **Parallel exploration.** For fixed RTL, the lead agent can compare up to three configurations from one checkpoint in local ORFS. ChipGO monitors routing progress and can stop a trial that consistently trails the same peer. Early stopping is off by default.
- **Timing diagnosis.** Read-only specialists can trace a path through pins, nets and cells to available RTL sources. ChipGO separates cell and wire delay when connectivity and timing evidence support the calculation.
- **Experiment history.** The agent retrieves comparable changes, their goals and regression limits. Missing or incompatible measurements leave the conclusion open. The selected configuration still requires a formal run and independent verification.
- Local implementation, simulation and physical checks share one EDA image. Desktop bundles Python and supports digest-pinned pulls and local Dockerfile builds.
- General settings show Docker resources and image identity. Set the job limit and memory reserve or schedule a change of image source for the next launch.
- The startup window shows progress while components are verified. The Host starts after verification. The home animation pauses when idle.
- Windows imports PDF text from Docker and reads ORFS stage files using the container’s Linux paths.
- The Workbench keeps renamed conversations across archive and restore, and reloads the same project when the language changes during a read.

[Release notes](RELEASE_NOTES.md) · [Validation scope](VALIDATION-0.1.0.md)
