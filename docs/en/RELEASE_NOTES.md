## ChipGO v0.1.0

ChipGO Desktop separates the design engine, agent and Workbench into independent packages. The desktop app runs local simulation, implementation and physical checks in a shared Docker image.

- **Parallel exploration.** For fixed RTL, the lead agent can compare up to three configurations from one checkpoint in local ORFS. ChipGO monitors routing progress and can stop a trial that consistently trails the same peer. Early stopping is off by default.
- **Timing diagnosis.** Read-only specialists can trace a path through pins, nets and cells to available RTL sources. ChipGO separates cell and wire delay when connectivity and timing evidence support the calculation.
- **Experiment history.** The agent retrieves comparable changes, their goals and regression limits. Missing or incompatible measurements leave the conclusion open. The selected configuration still requires a formal run and independent verification.

Enable Linux containers in Docker. On first launch, pull the pinned toolchain from Docker Hub or build it locally with the bundled Dockerfile. ChipGO reuses the image after it passes verification.

Check Docker and the active image in General → Execution environment. Finish active jobs before changing the job limit, memory reserve or image source. Save, restart the app and run the full environment check.

The macOS app uses an ad hoc signature and has no Apple notarization. The Windows and Ubuntu installers have no platform signatures. The one-line installers verify the Ed25519 signature on the release manifest and check the size and SHA-256 digest of each download.
