# Architecture

All desktop targets share the workbench, Host, task contract and acceptance logic. Trusted engine scripts run on the host. Desktop bundles its own CPython runtime. Source builds resolve Python 3.11+ from PATH. Implementation, simulation and DRC/LVS run in isolated containers from one [EDA image](../../toolchain/Dockerfile) without a Docker socket mount.

```text
Natural-language task and project files
    ↓
DeepSeek Harness conversation and ChipGO EDA plugin
    ↓
Task contract, isolated work copy, and input admission
    ↓
Durable supervisor and platform runner
    ↓
Reports and artifacts
    ↓
Independent verification and workbench
```

For package entry points, dependency rules and test commands, see the [code map](../../ARCHITECTURE.md).

## Application and execution boundaries

The [Host API](../../plugins/dsh/agent/src/host-services.cjs) separates the Agent from native capabilities. [Desktop](../../desktop/src/agent-host.cjs) supplies the trial gate, session management, manuals and local API. The [Community distribution](../../plugins/dsh/README.md) loads both plugins in stock DSH without those services. The renderer uses its browser fallback. Desktop remains the supported installation.

Electron starts a local DeepSeek Harness Host with a separate Node runtime. The Host supplies planning, skills, questions, and trajectories. The EDA plugin scopes files and tools to the conversation. A durable supervisor executes admitted calls. Recovery reads the same run records and rechecks frozen inputs, stage receipts, and checkpoints.

Desktop assembles three components. `host-runtime` provides Node. `dsh-runtime` contains the CLI, Cordis and official plugins installed from a separate production lockfile. `chipgo-workbench` contains the versioned workbench and layout viewer. Electron owns windows, credentials and native actions exposed through the bridge. The Host and CLI share one set of DSH services, independent of any global DSH installation.

Developers can build each component separately. Releases sign a verified combination, and upgrades and rollbacks still apply to the entire desktop installation.

| Platform | Managed execution | Invocation boundary |
| --- | --- | --- |
| Windows 11 x64 | Docker Desktop | Runs pinned Linux amd64 containers on the local Docker engine |
| Ubuntu 26.04 LTS Desktop x64 | Local Docker | Uses a local Linux engine or configures rootless Docker |
| macOS Apple Silicon | Docker Desktop | Runs pinned Linux amd64 containers on the local Docker engine |

All targets preserve argument-array boundaries and share the digest-pinned implementation tools and independent checks. Each desktop can select a configured SSH backend in the workbench. [Local environments](EDA_ENVIRONMENT.md) · [SSH backend](SSH_BACKEND.md)

## Read-only collaboration

Standard, Front-end Design, Back-end Implementation and Optimization & Closure use DSH subagents, messages and the Agent Team board. New sessions enable Agent Team by default. The native switch can disable it. The lead handles routine work directly. For an explicit review, ask the lead to have timing and physical analysts independently review the latest failed checks and return evidence before making any changes.

The lead creates and claims board tasks, then calls `subagent` for an independent context or `subagent_fork` to share prior conversation context. Creating a board item does not launch an analyst. Defaults allow one level and three concurrent analysts. ChipGO suggests timing and electrical, physical, RTL or PPA analysis from failed verifier checks. The lead can also request independent review. It checks the task version, snapshot, run and evidence, resolves disagreements and closes the tasks. Only the lead selects checkpoints, edits files, runs experiments or requests acceptance. Existing approvals and independent verification still apply.

- Delegation requires a confirmed built-in ORFS task. Plan mode, read-only access, disabled Team mode and the delivery reserve block delegation. Before admission analysts can read only the confirmed work copy and team board.
- After admission the lead opens the design state with `design_summary`. Analysts may query snapshots, metrics, graphs, layout and owned run evidence. Reading a report cannot trigger run recovery. Analysts cannot execute commands, submit hypotheses, edit the board or delegate further.
- The Host checks live DSH ancestry, session, project, task version and requirements digest. A version or digest change requires a fresh delegation. Child model usage is charged to the lead task under diagnosis. Concurrent requests reserve output capacity. Input usage and cost estimates depend on provider metering.

## Run state and acceptance

An independent verification failure records the attempt's evidence. A recoverable supervisor waits for failure review before accepting an allowed parameter repair or input readmission within the task budget. A passing verdict completes the run and closes the bridge. Startup failure, cancellation, and worker loss have distinct outcomes. The Host reads durable state after reattachment.

The workbench reads measured metrics, source reports, and artifacts. Independent checks determine acceptance, and missing metrics remain unknown. Functional acceptance freezes the self-checking testbench, recursively referenced literal includes, and its data-file contract. Put each literal include on its own line and admit the referenced files explicitly. Separately compiled verification libraries can use a maintainer acceptance package. Interpret self-test results according to the measured coverage. [Acceptance and repair policy](REPAIR_POLICY.md)

## Startup and access

Packages record the Host runtime version, architecture, and SHA-256. The startup screen shows toolchain and Host readiness. The local API listens on loopback and authenticates each request. Native IPC accepts requests from the current Host's main frame in the owned window. Layout and report reads resolve real paths before checking run and attempt ownership.

Isolated work copies, input hashes, and checkpoint receipts bound the repair scope. Use a separate environment for untrusted designs or independent evaluations, and put fixed verification logic outside the agent's write access. [Local API](AGENT_API.md) · [Security policy](../SECURITY.md)
