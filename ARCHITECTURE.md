# ChipGO code map

[中文源码地图](docs/zh/ARCHITECTURE.md#源码地图) · [Execution model](docs/en/ARCHITECTURE.md) · [Contributing](docs/CONTRIBUTING.md)

Start in [Desktop](desktop/src/main.cjs) to follow application startup. Start in [the Agent plugin](plugins/dsh/agent/src/host.mjs) to follow a tool call. Desktop owns the user profile and assembles a pinned DeepSeek Harness (DSH) installation. The two plugins have their own manifests and versions.

```text
desktop/                        Electron shell, setup, packaging and native bridge
  src/                          Main process, preload and DSH client overrides
  runtime/dsh/                  Independent production CLI manifest and lock
plugins/dsh/
  workbench/                    Renderer, panels and layout viewer
  agent/                        Session binding, tools, local API and recovery
core/                           Design state, optimization and execution policy
engine/
  runner/                       Node supervisor, tool transport and run snapshots
  chipgo_engine/                Python flows, technology data and verification
toolchain/                      Pinned tool distributions and provisioning
tests/                          Repository boundary checks
```

## Follow a task

1. [Desktop](desktop/src/profile.cjs) prepares the private profile. The [workbench](plugins/dsh/workbench/src/client.jsx) uses DSH services and the versioned [native bridge](plugins/dsh/workbench/src/bridge.js).
2. The [Agent](plugins/dsh/agent/src/tool-registration.mjs) binds tools to a session. [Core](core/src/index.mjs) exposes the confirmed task scope, analysis and policy through `@chipgo/core`.
3. [Run control](plugins/dsh/agent/src/runs.mjs) freezes the inputs and starts the [supervisor](engine/runner/supervisor.mjs). The supervisor communicates with the [Python bridge](engine/chipgo_engine/harness_bridge.py) and persists progress across Host restarts.
4. The [verifier](engine/chipgo_engine/verify.py) checks the artifacts. The Host projects recorded evidence back into the UI.

Core has no DSH, Electron or runner dependency. The runner imports public Core exports and engine files. [Architecture tests](tests/architecture.test.mjs) enforce this direction. The plugins still use selected desktop services, including session storage, appearance and setup. The managed Desktop is the supported distribution. A community plugin for a user-managed DSH is planned on a best-effort basis.

## What changes together

| Change | Where to start | Check from the root |
| --- | --- | --- |
| DSH or Cordis | [Upgrade guide](docs/zh/HARNESS_UPGRADE.md), [watch workflow](.github/workflows/harness-watch.yml) | `npm run harness:check` |
| Workbench or native bridge | [Workbench](plugins/dsh/workbench/), [Desktop](desktop/) | `npm run build` and `npm run test:e2e` |
| State, policies and contracts | [Core](core/) | `npm run test:core` |
| Scheduling or tool execution | [Engine](engine/) | `npm run test:engine` and `npm run test:integration` |
| Cross-package changes | [Workspace manifest](package.json) | `npm run check` |

Install dependencies at the root with `npm ci`. Prepare the PDF parser as described in the [source quick start](README.md#run-the-desktop-application-from-source). `npm run dev` delegates to `desktop/`, where `npm start` still works. The root lock controls development. The CLI production lock and the Core isolation lock remain separate. Packaged Core uses the same npm exports as local workspaces.

## Compatibility

- `desktop/eda/engine.py` keeps existing workspace discovery working. The Python implementation lives under `engine/chipgo_engine/`. State, caches and evidence remain in `desktop/eda/.runtime/`. Recovery still requires a matching execution snapshot.
- `desktop/harness/repositories.json` is read by the checksum-pinned installer helper. `desktop/compat/` holds earlier desktop interfaces used by regression tests.
- Desktop builds the workbench and managed DSH separately, then verifies and signs a component set. Release upgrades and rollbacks apply to the complete installation. A global DSH installation is optional.
