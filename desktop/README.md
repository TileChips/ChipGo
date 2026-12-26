# ChipGO desktop

[中文产品文档](../README.zh.md) · [English product guide](../README.md) · [Architecture](../docs/en/ARCHITECTURE.md) · [Agent API](../docs/en/AGENT_API.md)

From this directory, install workspace dependencies in the repository root, download the pinned PDF parser and start the source workbench.

```powershell
npm.cmd --prefix .. ci
python -m pip download --require-hashes --no-deps --only-binary=:all: -r parser-requirements.txt --dest .runtime/parser-deps
npm.cmd start
```

`npm start` and the `start:dsh` alias build the DSH client and launch the same Electron workbench. On Windows, `start.ps1` also starts the source workbench. The app uses the installed EDA engine or a configured source checkout with the pinned toolchain. See the [EDA environment guide](../docs/en/EDA_ENVIRONMENT.md).

Run `npm run test:unit` for desktop regressions, `npm run test:python` for the engine suite and `npm run test:chipgo-api` for native API and workbench checks.

See the release guide for installer verification and upgrades on Windows, Ubuntu, and macOS. [Release guide](../docs/en/RELEASING.md)

Windows and Linux use the package name for profile discovery. macOS uses `ChipGO`.
