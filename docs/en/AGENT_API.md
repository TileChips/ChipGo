# Local Agent API

The ChipGO Desktop HTTP/JSON API listens on `127.0.0.1` under `/v1/`. Use it to call EDA tools, control the built-in agent or inspect the Workbench. These interfaces share projects, conversations, run records and reports.

Use `GET /v1/tools` for EDA tool schemas, `GET /v1/ui/tool-catalog?sessionId=...` for the tools visible in a conversation, and `GET /v1/ui/capabilities` for the loaded UI methods, stream modes, and desktop schemas. Capabilities depend on the plugins and profile in use.

## Start the Host and discover the connection

Open ChipGO and run the environment check. For background integrations, use `--api-only` to start the Host without a window. After [source setup](../CONTRIBUTING.md), run the following from `desktop/`.

```bash
npm start -- --api-only
```

The source app reads `desktop/.env.source`. Set `EDA_WORKSPACE` to the absolute checkout containing `desktop/eda/engine.py`. Keep source and installed profiles, credentials, workspaces and run records separate.

The Host chooses a free port and writes `dsh-home/eda-agent-api/connection.json` in the active profile. The file includes `apiVersion`, `url`, `tokenFile`, and the Host `pid`. The CLI checks the profile relocation pointer and the Windows installer's registered `user-data` directory in addition to the defaults below.

| Platform | Installed profile | Source profile |
| --- | --- | --- |
| Windows 11 x64 | `user-data` beside the executable, with a relocation pointer under `%APPDATA%\eda-agent-studio` | `%APPDATA%\ChipGO-Source` |
| Ubuntu 26.04 LTS Desktop x64 | `$XDG_CONFIG_HOME/eda-agent-studio` | `$XDG_CONFIG_HOME/ChipGO-Source` |
| macOS on Apple Silicon | `~/Library/Application Support/ChipGO` | `~/Library/Application Support/ChipGO-Source` |

Ubuntu uses `~/.config` when `XDG_CONFIG_HOME` is unset. For a relocated profile, use the connection file in the active directory.

The CLI checks candidate discovery files against `/v1/health` and matches the API version and Host PID. If more than one instance is healthy, select one with `--connection <path>`. Explicit discovery uses `--connection`, then `DSH_HOME`, then `EDA_STUDIO_TEST_DATA`. With `DSH_HOME`, the file is under its `eda-agent-api/` subdirectory. Read the file again after a Host restart.

## Credentials

Use the connection URL from discovery. Send JSON POST bodies with `Content-Type: application/json`. The Host rejects requests with browser origins, cross-site requests, and unexpected Host headers.

| Credential file | Request header | Use |
| --- | --- | --- |
| `token`, or the file specified by `tokenFile` | `Authorization: Bearer <token>` | Required on every API request |
| `operator-token` | `X-EDA-Operator-Token` | Also required for `/v1/ui/*`, evidence maintenance, file review, and direct optimization |
| `approval-token` | `X-EDA-Approval-Token` | Also required to relay human replies to direct EDA operations or to forward a human request for requirement changes |

Keep credentials in local files and request headers. Clients running under the same OS account may be able to read the files. On Unix, the Host checks profile ownership and restricts credential access to the current user. Set `EDA_STUDIO_API=0` before startup to disable the API. To rotate credentials, stop the Host, remove the three credential files from the discovery directory, and restart the app. Existing session IDs remain usable. Session creation keys are scoped to the bearer credential.

## CLI quick start

Run the examples from the repository root. Set `CONNECTION` to the absolute connection file of the target instance. The example uses the macOS source profile. Add `--operator` for operator requests and `--human-answer` only for a human response or change request.

```bash
CONNECTION="$HOME/Library/Application Support/ChipGO-Source/dsh-home/eda-agent-api/connection.json"
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --path /v1/health
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --path /v1/projects
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --path /v1/tools
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --operator --path /v1/ui/capabilities
```

You can use a conversation created in the desktop app. Get its ID with `GET /v1/sessions`. To create a conversation, save the following as `create-session.json`, replacing the example path with an existing design directory.

```json
{"cwd":"/absolute/path/to/design"}
```

```bash
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --method POST --path /v1/sessions --key create-design-001 --body-file create-session.json
```

The response contains the session ID. Save it for subsequent requests. For example, save this request as `call.json` to inspect the conversation's available tools.

```json
{"name":"eda_hello","arguments":{}}
```

Set `SESSION_ID` to the returned ID. Submit the request, then set `OPERATION_ID` to the operation's returned `id` and poll it.

```bash
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --method POST --path "/v1/sessions/$SESSION_ID/tools" --key inspect-tools-001 --body-file call.json
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --path "/v1/operations/$OPERATION_ID"
```

## Direct EDA operations

| Method and path | Purpose |
| --- | --- |
| `GET /v1/` | Read the API version, route inventory, and operation rules |
| `GET /v1/health` | Read the Host PID and active operation count |
| `GET /v1/tools` | Read tool names, descriptions, and argument schemas |
| `GET /v1/projects` | List registered projects and their conversations |
| `GET /v1/sessions` | List conversations and their archive state |
| `POST /v1/sessions` | Create or reuse a conversation with `{cwd}` |
| `GET /v1/sessions/{id}` | Read task state, current run, and durable run snapshots |
| `GET /v1/sessions/{id}/events` | Page through the trajectory and tool call audit events |
| `POST /v1/sessions/{id}/tools` | Submit a `{name,arguments}` tool call |
| `POST /v1/sessions/{id}/file-review` | Review a pending project file change using the operator credential |
| `GET /v1/operations` | Page through recorded operations. Filter by `sessionId` if needed |
| `GET /v1/operations/{id}` | Inspect status, pending questions, tool output, and the Harness receipt when present |
| `POST /v1/operations/{id}/answer` | Relay a human answer to an active operation |
| `POST /v1/operations/{id}/cancel` | Request cooperative cancellation with `{}`, then poll the operation |

List endpoints use a nonnegative `offset` and a `limit` of 1 to 200. A trajectory event with `truncated:true` provides a preview. Use the original report or exported trajectory for full evidence. Direct API calls and results are recorded as `plugin:eda-api/call` and `plugin:eda-api/result` audit events.

Supply `Idempotency-Key` on session creation and tool calls. A same-key tool retry with the same arguments returns the existing operation. Reusing the key with different arguments returns HTTP `409`. A new task needs a new creation key if the original session was deleted. The Host accepts one direct API operation at a time per session and guards against conflicts with a running model turn.

HTTP `202` acknowledges submission. Poll until `succeeded`, `failed`, `cancelled`, or `interrupted`. Handle `waiting_for_user` by relaying the question. Inspect `result.isError` and verify the run's independent acceptance report separately from the tool result. Operations can continue after the HTTP connection closes. Cancelling an API operation uses cooperative cancellation. Use `eda_cancel` to stop an independent EDA run, then check its final state.

After a Host restart, check any `interrupted` operation against the session snapshot, `eda_state`, and `eda_runs` before submitting more work. Operations are durable and interrupted calls are not automatically replayed. The operation store is under `operations/` in the discovery directory. The direct API request body limit is 256 KiB, and the API operation deadline is 24 hours. Individual tools can have shorter execution deadlines.

### Relay human confirmation

When a tool operation reports `waiting_for_user`, show the complete pending question and scope to the user. Use the returned `question.id` and the question's actual answer fields. Set `humanConfirmed:true` only for a response the user has given.

```json
{
  "questionId": "<current-question-id>",
  "humanConfirmed": true,
  "answer": {
    "answers": [{"id": "<question-item-id>", "selected": ["<user-selected-option>"]}]
  }
}
```

Save the body as `answer.json` and send it with the approval credential.

```bash
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --method POST --path "/v1/operations/$OPERATION_ID/answer" --human-answer --body-file answer.json
```

For a requirement change, send `task_revise` with the actual user request in the top-level `humanRequest`, set `humanConfirmed:true`, and include the approval credential. Set `arguments.user_quote` to the relevant wording from the request. Preserve the user's refusal or changes when relaying answers. Re-read operation state after a stale question response.

### Design execution and reports

1. Inspect design inputs with `project_list`, `project_read`, and `project_search`. Use `project_prepare` for project intake and `eda_preflight` to check the intended environment. Restricted tools can vary with the work mode and confirmation state.
2. Call `task_propose` with the design scope, interface, clock period, acceptance policy, and requested execution target. For a local snapshot, copy the provenance object from `task_source`. For a Git benchmark, supply the HTTPS repository and full commit. Pass the same `project_path` to both calls when selecting a design subdirectory.
3. Relay the task confirmation. Call `eda_begin` with the implementation configuration or the required design inputs. Use `eda_flow_profiles` to list available flow profiles. Built-in ORFS runs can use local execution or a confirmed SSH target.
4. Advance with `eda_advance` for one step or `eda_autopilot` for a batch. Inspect `eda_status` and `eda_state` while the run is active. For an external repair decision, cite current attempt evidence in `eda_review` and submit the next execution action separately.
5. Use `eda_verify` for independent acceptance. Read `run_summary`, `eda_report`, and `eda_evidence` for the verdict, scope, measurements, and references. Use `eda_reverify` to check eligible existing run artifacts.

The default task acceptance policy is `physical-signoff`. Choose `functional-and-physical` to require a frozen functional testbench or reference. Set `sdcPolicy:"fixed"` when the task requires unchanged SDC. Set optional limits and final verification reserves in `definition.execution.cost_budget`, then read cumulative cost with `task_budget` and the attempt ledger with `task_attempts`. See [repair and acceptance policy](REPAIR_POLICY.md) and [flow profiles and adapters](FLOW_ADAPTERS.md).

Use `eda_recover({run,resume:true})` to reconnect to an eligible run or reuse a verified checkpoint. Inspect `eda_repair_policy` before restarting with parameter changes. A routing probe records diagnostic evidence. Use the independent verdict from the formal run for acceptance. See [SSH execution and recovery](SSH_BACKEND.md) and [adapter diagnostics](FLOW_ADAPTERS.md#diagnostics).

Pass an owned run ID or tag to status and evidence tools that accept `run`. Use `eda_evidence` to locate stage metrics, timing, DRC, LVS, or electrical findings, and use `eda_read` or `eda_present` to inspect or present the returned evidence references. Large text reports support byte pagination with `offset`, `limit`, and `nextOffset`. Review the original report when coverage is incomplete or a file fails integrity checks. See [workbench recovery](REPAIR_POLICY.md#recovery).

## Operator API

Requests under `/v1/ui/` require both the bearer and operator headers. Use the capabilities endpoint for exact method names and argument schemas. Business calls work with the background Host. Actions that manipulate visible UI require a ready desktop window.

| Method and path | Purpose |
| --- | --- |
| `GET /v1/ui/capabilities` | List business RPCs, streams, native methods, and schemas |
| `GET /v1/ui/tool-catalog?sessionId={id}` | Read the selected conversation's tool catalog |
| `POST /v1/ui/call` | Call a unary business method |
| `POST /v1/ui/streams` | Open an event, follow, or duplex stream |
| `GET /v1/ui/streams/{id}?cursor=0` | Read queued frames |
| `POST /v1/ui/streams/{id}/input` | Send input or end the input side of a duplex stream |
| `DELETE /v1/ui/streams/{id}` | Release a stream |
| `POST /v1/ui/desktop` | Submit a native desktop job |
| `GET /v1/ui/desktop/jobs/{id}` | Poll a native job |
| `GET /v1/ui/execution-timeline?sessionId={id}&runId={id}` | Read execution events. Omit `runId` for the conversation's default run |
| `GET /v1/ui/environment-check`, `POST /v1/ui/environment-check` | Read or run the environment check. `sessionId` is optional |
| `GET /v1/ui/execution-target`, `POST /v1/ui/execution-target` | Read, test, or save the execution target |
| `POST /v1/ui/ssh-evidence` | Inspect an SSH run's evidence or request artifact transfer |
| `GET /v1/ui/file?path={absolutePath}` | Read allowed file bytes. Use `HEAD` for headers |
| `POST /v1/maintenance/session-evidence` | Preview or purge owned evidence from deleted sessions. Supply explicit `sessionIds` and `execute:false` to preview. Use `execute:true` only for confirmed deletion |

### Business calls

Send a body with `endpoint` and `args` to `/v1/ui/call`. Provide an `Idempotency-Key` on every call, including reads. The JSON response uses `{ok:true,value:...}` or `{ok:false,error:{code,message,details}}`. Check `ok` even on HTTP `200`. The request body limit is 64 MiB.

For example, save the following as `workspace.json` to register an existing design directory.

```json
{"endpoint":"workspace/create","args":{"request":{"path":"/absolute/path/to/design"}}}
```

```bash
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --operator --method POST --path /v1/ui/call --key register-design-001 --body-file workspace.json
```

Use the returned `workspace.workspaceId` in `session/create` and the returned `sessionId` in `session/prompt`. Each line below represents a separate request with its own key.

```jsonl
{"endpoint":"session/create","args":{"request":{"workspaceId":"<workspace-id>"}}}
{"endpoint":"session/prompt","args":{"request":{"sessionId":"<session-id>","requestId":"message-001","mode":"queue","content":[{"type":"text","text":"Review post-route timing and identify the lowest-slack paths."}],"clientTimeZone":"UTC"}}}
```

`mode:"queue"` queues a turn, and `mode:"steer"` steers the current turn. The built-in agent uses the conversation's selected model. Use `session/follow` or `session/page` to read progress. An accepted prompt can still be queued or running.

Use `workspace/*` and `session/*` for projects and conversations, `directoryPicker/*` and `workspaceFiles/*` for scoped file operations, `fileUploads/upload` for attachments, and `llm/*` and `settings/*` for supported configuration. The capabilities catalog also describes terminal, background job, goal, plugin, and scheduling methods. Workspace deletion permanently removes its conversations and owned run artifacts. The project source directory is retained.

### Streams and UI questions

Open a stream with `POST /v1/ui/streams` and the appropriate `{endpoint,args}` body. For example, use `{"endpoint":"$events","args":{}}` for human questions or use `session/follow` with `args.request.address:{kind:"session",sessionId:"..."}`. Poll with `cursor=0` first and then use the returned `nextCursor`. Each poll returns up to 100 frames as `{cursor,value}` records. Read the event payload from `value`.

The `$events` stream supplies a `clientId` in the `ready` frame. A `waterfall` frame contains the event name, `eventId`, and current request. Relay the request to the user and return the actual response with a new idempotency key.

```json
{
  "endpoint": "$events/result",
  "humanConfirmed": true,
  "args": {
    "clientId": "<client-id-from-ready>",
    "eventId": "<current-event-id>",
    "outcome": {
      "kind": "result",
      "value": {"answers": [{"id": "<question-item-id>", "selected": ["<user-selected-option>"]}]}
    }
  }
}
```

For `approval/request`, the reply value is `"allowed-once"` or `"rejected"` according to the user's decision. `outcome.kind:"next"` passes control to another listener. Use `userQuestions/answer` for a question that continued in the background. Both response methods require the operator credential and `humanConfirmed:true`. Direct tool operation questions use [the separate approval endpoint](#relay-human-confirmation).

For a duplex stream such as `terminal/attach`, follow the catalog's input schema. Terminal input has a monotonically increasing `sequence` starting at 1 per attachment. Inspect acknowledgements and refusals before sending more input. Send `{end:true}` to end stream input and use `terminal/close` to close the terminal.

The Host allows up to 32 streams and releases a stream after two minutes without polling. Each stream retains at most 1,000 frames or 4 MiB. On `409 STREAM_GAP`, reopen the stream and read a fresh baseline. On `410 STREAM_GONE`, obtain a new stream ID. Closing an event stream relinquishes the client's ability to answer through that stream.

### Native desktop jobs

Use `POST /v1/ui/desktop` with a unique `Idempotency-Key` and a body containing `method` and `arguments`. The acknowledgement includes `jobId` and `poll`. Poll until the status is `succeeded`, `failed`, or `interrupted`, and check the returned result. After a Host restart, discover the new connection before polling the saved job ID.

```json
{"method":"view-state","arguments":{}}
```

Save the request as `view.json` and submit it as follows. Use the returned `poll` path for the GET request.

```bash
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --operator --method POST --path /v1/ui/desktop --key inspect-view-001 --body-file view.json
```

| Area | Methods and useful arguments |
| --- | --- |
| Product and window state | `bootstrap` returns product name and version. Use `view-state` for the active panel and run, `window-state` for geometry, and `set-window({focus:true})` to show and focus the window |
| Navigation | `navigate({panel:"workbench",sessionId,runId,tab:"overview"})` opens an owned run. Workbench tabs include Overview, Spec, Flow, Issues, Optimization, and History. Use the tab IDs published by the catalog |
| Conversation and trajectory | `conversation-action` reads or prepares drafts, controls the view, and looks up tool calls. `trajectory-action` controls the page, timeline, and inspector. `export-trajectory` returns redacted JSONL or Markdown. Review project content before sharing |
| Overview, reports, and layout | Use `workbench-action` for `focus-section`, `report-open`, `layout-open`, layout layers and heatmaps, or `stage-open`. Target sections and actions come from the schema. Use `read-workbench-summary` with `sessionId` and an optional `detailRunId` for run data |
| Evidence and scoped files | `read-workbench-file`, `list-workbench-files`, and `read-workbench-bytes` serve owned run evidence. `project-file-tree`, `read-design-input`, `file-viewer`, and `right-sidebar` expose project files or the current preview |
| Flow and optimization | `workbench-action` opens timeline events and diagnostics. `compare-runs`, `optimization-stage`, and `optimization-plan` expose matched evidence and validated implementation options. `stop-workbench-run` targets a specific owned session and run |
| Configuration | `environment-check`, `execution-target`, `manual-library`, `settings-state`, and `save-settings` expose supported configuration. `set-locale` selects the language and `set-appearance` updates the saved theme |
| Data and maintenance | `storage-info` describes the profile location. `delete-session` permanently removes a conversation and its owned evidence. `restart-host` restarts the underlying service |
| Capture | `capture` returns the actual window pixels as PNG with base64 `data`, `mediaType`, `width`, and `height`. Save the returned bytes in the client |

Start desktop automation by checking `bootstrap` and `view-state`. Use the published navigation and workbench methods to select the target session and verify the resulting state. Capture screenshots through `capture`. Pass explicit paths where supported, and save exported content in the client. System dialogs and account authentication can require user interaction.

### Receipts and errors

Reuse a business or native idempotency key only with the same request. To read fresh state, use a new key. A same-key retry returns the recorded result or job ID. A conflicting body returns `409`. On `UI_CALL_INTERRUPTED` or an interrupted desktop job, inspect the actual state before retrying. The `ui-receipts/` and `desktop-jobs/` directories may contain conversation or file data and should be protected along with the profile.

HTTP errors return `{"error":{"code":"...","message":"..."}}`. Common statuses are `400` for invalid input, `401` for a missing or invalid bearer token, `403` for a credential or origin restriction, `404` for an unknown resource, `409` for a state or key conflict, `413` for a large body, and `429` for a concurrency limit. For asynchronous operations, read the final result or error in the operation or job receipt.
