# Development and testing

Follow the [source quick start](../../README.md#run-the-desktop-application-from-source) and run `npm run setup` from the root. Choose `npm run setup -- --pull-image` to pull by digest or `npm run setup -- --build-image` to build locally. Switch later with `npm run runtime -- pull` or `npm run runtime -- build`. Use `npm run setup -- --build-image --no-cache` for an uncached Docker build. Unset `CHIPGO_RUNTIME_MANIFEST` before rebuilding to protect external image selections. `npm run doctor` checks existing dependencies, the client and all three PDKs without installing packages or pulling images. `npm run dev` starts the source app.

Preview reproducible outputs with `npm run clean -- --dry-run`. `npm run clean` removes dependencies, generated clients, runtime caches and the source image selection. It preserves configuration, virtual environments, sessions, projects, run history and Docker images.

For source checks, run `python -m pip install -r desktop/lint-requirements.txt` then `npm run check`. The following commands run in `desktop/`.

- `npm test` and `npm run test:unit` build the client and run portable Node tests. Desktop files ending in `.integration.test.js` run separately with `npm run test:integration`.
- `npm run test:ui` builds the client and runs the default Playwright suites. To select a file, run `npm run test:ui -- tests/keyboard-navigation.spec.js`. Use `npm run test:backend` for the provisioned backend.
- `npm run check:source` checks source formatting and development-machine paths, builds the client, and runs Node and Python regression tests.
- `npm run test:ui-fixes` uses an isolated development profile and the built-in API to check menu alignment, conversation deletion, page refresh, and a full restart.
- `npm run test:chipgo-api` checks the product API and workbench behavior in both languages. `npm run test:flow-profiles` checks flow configuration.
- `python ../engine/chipgo_engine/tests/run_suite.py --require-iverilog` requires the Icarus dependency. Ubuntu CI also runs `node --test tests/toolchain-setup.test.js` for rootless Docker, offline first launch, and temporary installer payloads. Use the pinned toolchain and the corresponding target platform for full EDA and installation qualification.

Source checks run on pushes to `main` and on pull requests. Maintainers trigger packaging and release workflows manually. [Contributing](../CONTRIBUTING.md)

## Qualification and distribution

- From `desktop/`, point `EDA_WORKSPACE` at the source root. With the local Docker engine and pinned image ready, run `EDA_STUDIO_REQUIRE_DOCKER_TESTS=1 npm run test:integration`. This requires a working toolchain and fails if an image is missing.
- The EDA image includes Verilator 5.040 for timed HDL and C++ testbenches, plus Icarus Verilog and vvp 13.0.
- Prepare a separate public source snapshot. Set `channel` to `public` in `src/runtime/release-series.json` and align the package version, lockfile and both documentation sets. Include `<!-- chipgo-channel: public -->` in each validation record. Development builds use `private`.
- Use `npm run dist:macos:arm64` for ad hoc testing. Run `npm run dist:macos:release` on a signing host configured with Developer ID, `CSC_NAME` and Apple notarization credentials. Qualify the installer that passes the production signature checks.
- Only public macOS qualification builds on the organization's `main` branch use signing in the packaging workflow. Configure `CSC_LINK`, `CSC_KEY_PASSWORD`, `CSC_NAME`, `APPLE_ID`, `APPLE_TEAM_ID` and `APPLE_APP_SPECIFIC_PASSWORD` as Actions secrets. Qualification stops if signing is unavailable.
