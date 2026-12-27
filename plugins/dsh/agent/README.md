# ChipGO EDA Host plugin

The desktop shell loads [host.mjs](host.mjs) in DeepSeek Harness. The plugin derives each tool call's session and project directory from the Harness execution context. The engine checkout supplies tools. The registered project supplies design files. Each conversation owns its task state, work copy, and run evidence.

[Community mode](../README.md) uses the running DSH CLI and a separate engine workspace. Desktop supplies optional services through the [Host API](src/host-services.cjs).

Use `eda_host` to check the loaded engine and runtime root. On Desktop, `GET /v1/tools` lists the direct tool schemas, and `GET /v1/ui/tool-catalog?sessionId=...` lists tools available to a conversation. [Local API](../../../docs/en/AGENT_API.md) · [Architecture](../../../docs/en/ARCHITECTURE.md)

## Execution and recovery

The confirmed task selects its local or SSH target. `eda_begin` admits the frozen inputs and starts a detached supervisor. `eda_advance` applies the next validated action, and `eda_autopilot` can advance a batch within the confirmed budget. Independent verification determines acceptance. [EDA environments](../../../docs/en/EDA_ENVIRONMENT.md) · [Acceptance policy](../../../docs/en/REPAIR_POLICY.md)

The plugin stores session state under `desktop/eda/.runtime/dsh/` in the bound engine workspace. Each durable run records its identity in `run.json`, status in `state.json`, liveness in `heartbeat.json`, and action receipts in `requests/` and `responses/`. The supervisor continues across Host restarts. Use `eda_recover` to reconnect to an eligible run and `eda_cancel` to request cancellation. For SSH runs, the remote monitor enforces the deadline and confirms cancellation. [Run recovery](../../../docs/en/WORKBENCH-RECOVERY.md) · [SSH execution](../../../docs/en/SSH_BACKEND.md)

## Configuration

| Setting | Default | Purpose |
| --- | --- | --- |
| `EDA_WORKSPACE` | Supplied by the shell | Absolute path to the bound engine workspace |
| `EDA_STUDIO_ACCESS` | `workspace` | Host tool access preset |
| `CHIPGO_EDA_IMAGE` | Set by ChipGO at startup | Verified local EDA image ID |
| `CHIPGO_EDA_PLATFORM` | Set by ChipGO at startup | Linux image platform |
| `CHIPGO_ENGINE_PYTHON` | Set by ChipGO at startup | Host Python 3.11+ for trusted engine scripts |
| `EDA_STUDIO_TIMEOUT` | 7200 seconds | Default stage timeout for new admissions |
| `EDA_STUDIO_RUN_IDLE_MS` | 1800000 | Idle timeout for a durable run |
| `EDA_STUDIO_HEARTBEAT_STALE_MS` | 15000 | Liveness threshold |
| `EDA_STUDIO_BEGIN_TIMEOUT_MS` | 600000 | Maximum wait for engine startup |
| `EDA_STUDIO_PROXY_TIMEOUT_MS` | 14400000 | Maximum wait for an action response |
| `EDA_STUDIO_CANCEL_GRACE_MS` | 12000 | Engine cleanup grace period |

The task contract controls attempt and action limits. Use `eda_configure` to set a per-conversation stage timeout for subsequent runs. [Default budgets and repair parameters](../../../docs/en/REPAIR_POLICY.md)
