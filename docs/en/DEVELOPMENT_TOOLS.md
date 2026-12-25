# Development and testing

From the source checkout's `desktop/` directory, run `npm ci` and `python -m pip install -r lint-requirements.txt`. Follow the source quick start to download the pinned document parser. [Source quick start](../../README.md#run-the-desktop-application-from-source)

- `npm test` and `npm run test:unit` build the client and run the same portable Node tests. Use `npm run test:integration` for site toolchains and `npm run test:legacy` for compatibility tests.
- `npm run test:ui` builds the client and runs the default workbench and local API tests. Use `npm run test:ui -- --config playwright.backend.config.cjs` for real backend verification, `npm run test:flow-profiles` for flow adapters, and `npm run test:ui -- --config playwright.harness.config.js` for source Harness integration.
- `npm run check:source` checks source formatting and development-machine paths, builds the client, and runs Node and Python regression tests.
- `npm run test:ui-fixes` uses an isolated development profile and the built-in API to check menu alignment, conversation deletion, page refresh, and a full restart.
- `npm run test:chipgo-api` checks the product API and workbench behavior in both languages. `npm run test:flow-profiles` checks flow configuration.
- `python eda/tests/run_suite.py --require-iverilog` requires the Icarus dependency. Ubuntu CI also runs `node --test tests/toolchain-setup.test.js` for rootless Docker, offline first launch, and temporary installer payloads. Use the pinned toolchain and the corresponding target platform for full EDA and installation qualification.

Source checks run on pushes to `main` and on pull requests. Maintainers trigger packaging and release workflows manually. [Contributing](../CONTRIBUTING.md)

## Qualification and distribution

- Run `EDA_STUDIO_REQUIRE_DOCKER_TESTS=1 npm run test:integration` on Linux, Ubuntu WSL or managed Lima with the pinned simulation image. For Lima, use a mounted checkout and the desktop runtime's Lima environment variables. A missing image fails this mode. The historical `picorv32_cpu` fixture and the bundled `picorv32` design have separate acceptance contracts.
- The simulation image includes Verilator 5.040 for timed HDL and C++ testbenches, plus Icarus Verilog and vvp 13.0.
- Prepare a separate public source snapshot. Set `channel` to `public` in `harness/release-series.json` and align the package version, lockfile and both documentation sets. Include `<!-- chipgo-channel: public -->` in each validation record. Development builds use `private`.
- Use `npm run dist:macos:arm64` for ad hoc testing. Run `npm run dist:macos:release` on a signing host configured with Developer ID, `CSC_NAME` and Apple notarization credentials. Qualify the installer that passes the production signature checks.
- Only public macOS qualification builds on the organization's `main` branch use signing in the packaging workflow. Configure `CSC_LINK`, `CSC_KEY_PASSWORD`, `CSC_NAME`, `APPLE_ID`, `APPLE_TEAM_ID` and `APPLE_APP_SPECIFIC_PASSWORD` as Actions secrets. Qualification stops if signing is unavailable.
