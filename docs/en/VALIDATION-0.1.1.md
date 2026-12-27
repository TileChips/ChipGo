# ChipGO v0.1.1 qualification

<!-- chipgo-channel: public -->

Candidate qualification covers macOS on Apple Silicon. Windows and Ubuntu still require independent testing.

- Verify the checksum, app signature, component manifest and bundled Python in `ChipGO-0.1.1-macOS-arm64.dmg`. Launch a separate copy with an isolated profile and leave existing apps, projects and sessions intact.
- Use Linux containers in Docker Desktop. Check first launch, restart, image switching, the five environment checks and settings in both languages. Record Docker cache and network conditions.
- Compare simulation and GDSII results using the same external design and configuration. Keep experimental data outside the source tree.
- Before public distribution, sign with Developer ID, complete Apple notarization and verify installation and updates on a fresh system. Publish installers only and embed the signed manifest in the release notes. Locally signed test packages are for testing only.
