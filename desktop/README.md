# ChipGO desktop

[中文产品文档](../README.zh.md) · [English product guide](../README.md) · [Architecture](../docs/en/ARCHITECTURE.md) · [Agent API](../docs/en/AGENT_API.md)

From the repository root, use Node.js 24.24.0, Python 3.11+ with pip and a running Docker engine in Linux container mode.

```sh
npm run setup
npm run doctor
npm run dev
```

Within `desktop/`, `npm start` builds the DSH client and launches the Electron workbench. On Windows, `start.ps1` also starts the source workbench. The source app reads `desktop/.env.source`. Packaged apps include the engine and a private Python interpreter. See the [EDA environment guide](../docs/en/EDA_ENVIRONMENT.md).

Run `npm run test:unit` for desktop regressions, `npm run test:python` for the engine suite and `npm run test:chipgo-api` for native API and workbench checks.

See the release guide for installer verification and upgrades on Windows, Ubuntu, and macOS. [Release guide](../docs/en/RELEASING.md)

Windows and Linux use the package name for profile discovery. macOS uses `ChipGO`.
