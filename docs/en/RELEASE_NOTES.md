## ChipGO v0.1.0

ChipGO Desktop separates the design engine, agent and Workbench into independent packages. The desktop app runs local simulation, implementation and physical checks in a shared Docker image.

Enable Linux containers in Docker. On first launch, pull the pinned toolchain from Docker Hub or build it locally with the bundled Dockerfile. ChipGO reuses the image after it passes verification.

Check Docker and the active image in General → Execution environment. Finish active jobs before changing the job limit, memory reserve or image source. Save, restart the app and run the full environment check.

The Workbench refreshes to the latest run unless you selected a specific one. If a new conversation is missing from the session list, ChipGO refreshes the list before opening it. Keyboard focus and selections stay on the same timeline events as earlier conversation history loads.

On Windows, PDF imports now keep the extracted text separate from Docker status messages. ORFS snapshots preserve Linux paths inside the container. Renamed conversations retain their titles after you archive and restore them.

The macOS app uses an ad hoc signature and has no Apple notarization. The Windows and Ubuntu installers have no platform signatures. The one-line installers verify the Ed25519 signature on the release manifest and check the size and SHA-256 digest of each download.
