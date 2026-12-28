# Changelog

## ChipGO v0.1.0

- **Parallel exploration.** For fixed RTL, the lead agent can compare up to three configurations from one checkpoint in local ORFS. ChipGO monitors routing progress and can stop a trial that consistently trails the same peer. Early stopping is off by default.
- **Timing diagnosis.** Read-only specialists can trace a path through pins, nets and cells to available RTL sources. ChipGO separates cell and wire delay when connectivity and timing evidence support the calculation.
- **Experiment history.** The agent retrieves comparable changes, their goals and regression limits. Missing or incompatible measurements leave the conclusion open. The selected configuration still requires a formal run and independent verification.
- Local implementation, simulation and physical checks share one EDA image. Desktop bundles Python and supports digest-pinned pulls and local Dockerfile builds.
- General settings show Docker resources and image identity. Set the job limit and memory reserve or schedule a change of image source for the next launch.
- The startup window shows progress while components are verified. The Host starts after verification. The home animation pauses when idle.
- Windows imports PDF text from Docker and reads ORFS stage files using the container’s Linux paths.
- The Workbench keeps renamed conversations across archive and restore, and reloads the same project when the language changes during a read.

[Release notes](RELEASE_NOTES.md) · [Validation scope](VALIDATION-0.1.0.md)
