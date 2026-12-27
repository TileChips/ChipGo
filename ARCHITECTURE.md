# ChipGO code map

[中文源码地图](docs/zh/ARCHITECTURE.md#源码地图) · [Execution model](docs/en/ARCHITECTURE.md) · [Contributing](docs/CONTRIBUTING.md)

Start in [Desktop](desktop/src/main.cjs) to follow application startup. Start in [the Agent plugin](plugins/dsh/agent/src/host.mjs) to follow a tool call. Desktop owns the user profile and assembles a pinned DeepSeek Harness (DSH) installation. The two plugins have their own manifests and versions.

```text
desktop/                        Electron shell, setup, packaging and native bridge
  src/                          Main process, preload and DSH client overrides
    ipc/                        Sender checks and native channel handlers
  tooling/                      Node-only APIs for local control, setup and packaging
  scripts/                      Command-line tools and build hooks
  compat/                       Legacy Studio entry and skill library
  runtime/dsh/                  Independent production CLI manifest and lock
plugins/dsh/
  workbench/                    Desktop and Community clients, panels and layout viewer
    src/data/                   Session and result loading
    src/panels/                 Workbench pages and reusable panels
    src/commands/               File, layout and section actions
    src/reader/                 Report navigation, search and controls
  agent/                        Session binding, Host API and recovery
    src/tools/                  Registrations grouped by workflow
    src/services/               Admission, proposals, revisions and recovery
    src/results/                Bounded reads of recorded verdicts
    src/api/                    Desktop UI routes
  shared/                       Project files, session IDs and presentation contracts
  build-community.mjs           Standalone npm packages for stock DSH
core/                           Design state, optimization and execution policy
engine/
  runner/                       Node supervisor, tool transport and run snapshots
    api/                        Public entry points for projects, tasks, plans, results, execution and runtime
  chipgo_engine/                Python flows, technology data and verification
toolchain/                      Pinned tool distributions and provisioning
tests/                          Repository boundary checks
```

## Follow a task

1. [Desktop](desktop/src/profile.cjs) prepares the private profile. The [workbench](plugins/dsh/workbench/src/client.jsx) uses DSH services and the versioned [native bridge](plugins/dsh/workbench/src/bridge.js).
2. The [Agent](plugins/dsh/agent/src/tool-registration.mjs) binds tools to a session. [Core](core/src/index.mjs) exposes the confirmed task scope, analysis and policy through `@chipgo/core`.
3. [Run control](plugins/dsh/agent/src/runs.mjs) freezes the inputs and starts the [supervisor](engine/runner/supervisor.mjs). The supervisor communicates with the [Python bridge](engine/chipgo_engine/harness_bridge.py) and persists progress across Host restarts.
4. The [verifier](engine/chipgo_engine/verify.py) checks the artifacts. The Host projects recorded results back into the UI.

Core has no DSH, Electron or runner dependency. The runner imports public Core exports and engine files. [Architecture tests](tests/architecture.test.mjs) enforce this direction. [Plugin tests](tests/dsh-plugins.test.mjs) reject imports from Desktop in both plugins. The [Desktop adapter](desktop/src/agent-host.cjs) installs the versioned [Host API](plugins/dsh/agent/src/host-services.cjs) before DSH loads the Agent. The browser receives native capabilities through the preload bridge.

Desktop is the supported distribution. The [Community packages](plugins/dsh/README.md) reuse the same Agent and Workbench in a user-managed DSH profile. They share the running CLI's services and leave profile settings, native session deletion, local API startup and application updates to the user. Compatibility with third-party plugins and custom configuration is best effort.

## Choose a plugin entry point

| Caller | Agent | Workbench |
| --- | --- | --- |
| Desktop runtime | [Desktop services](plugins/dsh/agent/desktop.cjs) and [Host](plugins/dsh/agent/host.mjs) | [Desktop](plugins/dsh/workbench/desktop.mjs) and [preload](plugins/dsh/workbench/preload.mjs) |
| Build and verification scripts | [Presets and preflight](plugins/dsh/agent/tooling.mjs) | [Build](plugins/dsh/workbench/build.mjs) and [compatibility checks](plugins/dsh/workbench/tooling.mjs) |
| Offline session analysis | [Decision and route replay](plugins/dsh/agent/replay.mjs) | — |
| Legacy Studio | [Response recovery](plugins/dsh/agent/compat.mjs) | — |

Only the first row belongs to the Desktop runtime. The source utilities stay outside package exports. Run `npm run test:structure` after changing the boundaries.

[Core policy](core/src/policy/requirements.mjs) checks revisions, clock constraints and physical input locks. The [Runner](engine/runner/task.mjs) reads the inputs and saves the frozen requirements after validation succeeds.

## Run data

[Planning](engine/runner/api/planning.mjs) prepares changes and checkpoints. [Results](engine/runner/api/results.mjs) reads completed runs. Use `results` for measured values, `verdict` for acceptance, `reports` for readable analysis, `artifacts` for generated files and `logs` for command output. Keep the `eda_evidence` tool, serialized fields, existing file names in run directories and the legacy `@chipgo/runner/evidence` alias stable for existing clients.

Run `npm run perf:workbench -- --check` from the root to compile both clients and profile synthetic histories of 10, 100 and 1,000 runs. [The benchmark](tests/profile-workbench.mjs) reports the median of three warm reads and enforces size limits for bundles and responses. Timing is diagnostic. The Host sorts and deduplicates metadata before loading reports for the visible rows. Polling one run looks up its ID in the active and archived directories.

The Host caches at most 2,048 history headers. It checks both metadata files on each listing and reloads visible rows. Progress polling bypasses the cache. CI checks static imports and CommonJS dependencies for cycles and caps the compressed Desktop and Community clients at 430 and 350 KiB respectively.

For a local complexity check, run `npm run check:complexity -- <system-raw-facts.json> <python-raw-facts.json>` with fresh Archify exports from the repository and `engine/chipgo_engine`. The check compares analyzed source text to the checkout. Function complexity must stay below 80 for project JavaScript and 70 for Python. CI does not require Archify.

## Extension points

- Native operations enter through the [IPC registry](desktop/src/ipc/registry.cjs). Desktop loads the [Agent port](plugins/dsh/agent/desktop.cjs) and the [Workbench port](plugins/dsh/workbench/desktop.mjs). Both plugins share [contracts](plugins/dsh/shared/) without importing each other.
- Register a new tool in [its workflow](plugins/dsh/agent/src/tools/) and declare its access and visibility in the [policy catalog](engine/runner/tool-policies.mjs). The registration wrapper enforces confirmation even when Community uses stock DSH policies.
- The [Runner public exports](engine/runner/package.json) point at the same files in source and packaged builds. Plugins use those relative paths so the detached process needs no extra module resolver. [Execution files](engine/runner/execution-files.json) list the transitive JavaScript sources pinned for new runs. Update the list when the supervisor import graph changes. Older records keep their original snapshot checks.
- The [Desktop client](plugins/dsh/workbench/src/client.jsx) and [Community client](plugins/dsh/workbench/src/community.jsx) mount a [shared surface](plugins/dsh/workbench/src/client-surface.jsx). Keep native actions, application updates and shell styling in the Desktop entry.

## Runtime paths and contracts

| Path | Owner and purpose |
| --- | --- |
| `desktop/src/runtime/` | Shell code that manages installed components |
| `desktop/runtime/dsh/` | Versioned production CLI manifest and npm lock |
| `desktop/.runtime/` | Local build output and staged tools |
| `<workspace>/desktop/eda/.runtime/` | Per-workspace sessions, runs and verification reports |

Desktop setup uses the [Runner runtime API](engine/runner/api/runtime.cjs) for release identity, inventory and Docker commands. Native execution selects a Python 3.11+ interpreter on the host. Container execution uses its own interpreter and path mapping.

The [stage list](engine/chipgo_engine/flow-stages.json) governs the physical flow, timeline and operation schemas. The [bridge](engine/chipgo_engine/harness_bridge.py) checks authorization and state before dispatching actions. [Physical flow](engine/chipgo_engine/physical_flow.py) selects the backend and reads its metrics. The [script entry](engine/chipgo_engine/script_flow.py) selects a [local adapter](engine/chipgo_engine/script_adapter.py) or its [SSH subclass](engine/chipgo_engine/ssh_flow.py). Keep the engine inventory and the registered and SSH worker manifests in sync when moving Python files.

The Agent [discovers durable runs](plugins/dsh/agent/src/durable-runs.mjs) and [projects their results](plugins/dsh/agent/src/read-model.mjs). The Workbench [reader](plugins/dsh/workbench/src/reader/report-reader.jsx) delegates virtual rows and revision-scoped caching to [its viewport hook](plugins/dsh/workbench/src/reader/use-report-viewport.js). [DSH DOM bindings](plugins/dsh/workbench/src/dsh-dom.mjs) isolate private client class names. The browser entry remains available without a compatible native bridge, with native actions disabled.

## What changes together

| Change | Where to start | Check from the root |
| --- | --- | --- |
| DSH or Cordis | [Upgrade guide](docs/zh/HARNESS_UPGRADE.md), [watch workflow](.github/workflows/harness-watch.yml) | `npm run harness:check` |
| Agent tools and policy | [Agent](plugins/dsh/agent/) | `npm run test:agent` |
| Workbench, native bridge | [Workbench](plugins/dsh/workbench/), [Desktop](desktop/) | `npm run test:workbench`, `npm run test:desktop` and `npm run test:e2e` |
| Community tarballs | [Community](plugins/dsh/README.md) | `npm run test:community` |
| State, policies and contracts | [Core](core/) | `npm run test:core` |
| Scheduling or tool execution | [Engine](engine/) | `npm run test:runner`, `npm run test:engine` and `npm run test:integration` |
| Cross-package changes | [Workspace manifest](package.json) | `npm run check` |

Install dependencies at the root with `npm ci`. Prepare the PDF parser as described in the [source quick start](README.md#run-the-desktop-application-from-source). `npm run dev` delegates to `desktop/`, where `npm start` still works. The root lock controls development. The CLI production lock and the Core isolation lock remain separate. Packaged Core uses the same npm exports as local workspaces.

## Compatibility

- `desktop/eda/engine.py` keeps existing workspace discovery working. The Python implementation lives under `engine/chipgo_engine/`. State, caches and evidence remain in `desktop/eda/.runtime/`. Recovery still requires a matching execution snapshot.
- `desktop/harness/repositories.json` is read by the checksum-pinned installer helper. `desktop/compat/` holds earlier desktop interfaces used by regression tests.
- Desktop builds the workbench and managed DSH separately, then verifies and signs a component set. Release upgrades and rollbacks apply to the complete installation. A global DSH installation is optional.
