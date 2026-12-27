# 本地 Agent API

ChipGO Desktop 的 HTTP/JSON API 仅监听 `127.0.0.1`，使用 `/v1/` 路径。可直接调用 EDA 工具、控制内置 Agent 或读取工作台状态。各接口共享工程、会话、运行记录和报告。

通过 `GET /v1/tools` 获取 EDA 工具的参数规范，通过 `GET /v1/ui/tool-catalog?sessionId=...` 查看对话可用的工具，通过 `GET /v1/ui/capabilities` 查看已加载的界面方法、流模式和桌面参数规范。可用能力取决于当前插件与配置。

## 启动 Host 与定位连接文件

打开 ChipGO 并确认环境自检通过。后台集成可用 `--api-only` 启动 Host，无需打开窗口。按[源码指南](../CONTRIBUTING.md)准备环境后，从 `desktop/` 执行以下命令。

```bash
npm start -- --api-only
```

源码版读取 `desktop/.env.source`。`EDA_WORKSPACE` 指向包含 `desktop/eda/engine.py` 的仓库绝对路径。源码版和安装版使用独立配置，不能共用工作区、凭据或运行记录。

Host 选择可用端口，在当前配置目录写入 `dsh-home/eda-agent-api/connection.json`，其中包括 `apiVersion`、`url`、`tokenFile` 和 Host 的 `pid`。除下表默认路径外，CLI 还会检查配置目录迁移指针和 Windows 安装器登记的 `user-data` 目录。

| 平台 | 安装版配置目录 | 源码版配置目录 |
| --- | --- | --- |
| Windows 11 x64 | 安装目录下的 `user-data`，迁移指针位于 `%APPDATA%\eda-agent-studio` | `%APPDATA%\ChipGO-Source` |
| Ubuntu 26.04 LTS Desktop x64 | `$XDG_CONFIG_HOME/eda-agent-studio` | `$XDG_CONFIG_HOME/ChipGO-Source` |
| macOS Apple Silicon | `~/Library/Application Support/ChipGO` | `~/Library/Application Support/ChipGO-Source` |

Ubuntu 未设置 `XDG_CONFIG_HOME` 时使用 `~/.config`。如果迁移过数据，请使用实际目录中的连接文件。

CLI 使用 `/v1/health` 验证候选连接文件，匹配 API 版本和 Host PID。有多个健康实例时，使用 `--connection <path>` 选择目标。显式发现依次使用 `--connection`、`DSH_HOME` 和 `EDA_STUDIO_TEST_DATA`。设置 `DSH_HOME` 时，到其 `eda-agent-api/` 子目录读取连接文件。Host 重启后重新读取该文件。

## 访问凭据

使用连接文件中的 URL。发送 JSON POST 请求时设置 `Content-Type: application/json`。Host 拒绝带浏览器来源、跨站或 Host 请求头不匹配的请求。

| 凭据文件 | 请求头 | 用途 |
| --- | --- | --- |
| `token` 或 `tokenFile` 指定的文件 | `Authorization: Bearer <token>` | 每个 API 请求都需要 |
| `operator-token` | `X-EDA-Operator-Token` | `/v1/ui/*`、证据维护、文件审查和直接优化还需要此凭据 |
| `approval-token` | `X-EDA-Approval-Token` | 转交直接 EDA 操作的用户回复或需求变更还需要此凭据 |

凭据应保存在本机文件和请求头中。同一操作系统账号下运行的客户端可能读取这些文件。Unix 平台的 Host 检查配置目录归属，并将凭据读取权限限制在当前用户。启动前设置 `EDA_STUDIO_API=0` 可停用 API。要轮换凭据，先停止 Host，再删除连接文件所在目录下的三个凭据文件，最后重启应用。现有会话 ID 仍可使用。会话创建幂等键与 Bearer 凭据绑定。

## CLI 快速开始

在仓库根目录运行以下示例。将 `CONNECTION` 设为目标实例连接文件的绝对路径。下方示例采用 macOS 源码版。操作员请求加 `--operator`，转交用户实际回复或需求变更时加 `--human-answer`。

```bash
CONNECTION="$HOME/Library/Application Support/ChipGO-Source/dsh-home/eda-agent-api/connection.json"
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --path /v1/health
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --path /v1/projects
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --path /v1/tools
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --operator --path /v1/ui/capabilities
```

可以直接使用桌面应用中已有的对话，通过 `GET /v1/sessions` 获取其 ID。若要创建对话，将下面的内容保存为 `create-session.json`，并将示例路径替换为已存在的设计目录。

```json
{"cwd":"/absolute/path/to/design"}
```

```bash
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --method POST --path /v1/sessions --key create-design-001 --body-file create-session.json
```

保存响应中的会话 ID，以便后续调用。例如，将以下请求保存为 `call.json`，用于查看对话的可用工具。

```json
{"name":"eda_hello","arguments":{}}
```

将 `SESSION_ID` 设为返回的会话 ID。提交请求后，将 `OPERATION_ID` 设为操作响应中的 `id`，再轮询状态。

```bash
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --method POST --path "/v1/sessions/$SESSION_ID/tools" --key inspect-tools-001 --body-file call.json
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --path "/v1/operations/$OPERATION_ID"
```

## 直接调用 EDA

| 方法与路径 | 用途 |
| --- | --- |
| `GET /v1/` | 读取 API 版本、路由清单和操作规则 |
| `GET /v1/health` | 读取 Host PID 与活动操作数 |
| `GET /v1/tools` | 读取工具名称、说明和参数规范 |
| `GET /v1/projects` | 列出已登记的工程及其对话 |
| `GET /v1/sessions` | 列出对话和归档状态 |
| `POST /v1/sessions` | 通过 `{cwd}` 创建或复用对话 |
| `GET /v1/sessions/{id}` | 读取任务状态、当前运行和持久化运行快照 |
| `GET /v1/sessions/{id}/events` | 分页读取对话轨迹和工具调用审计事件 |
| `POST /v1/sessions/{id}/tools` | 提交包含 `{name,arguments}` 的工具调用 |
| `POST /v1/sessions/{id}/file-review` | 用操作员凭据审查待确认的工程文件变更 |
| `GET /v1/operations` | 分页读取操作记录，可按 `sessionId` 筛选 |
| `GET /v1/operations/{id}` | 检查状态、待答问题、工具输出和已生成的 Harness 回执 |
| `POST /v1/operations/{id}/answer` | 向活动操作转交用户回复 |
| `POST /v1/operations/{id}/cancel` | 用 `{}` 请求协作式取消，随后轮询操作 |

分页接口接受非负 `offset` 和 1 到 200 的 `limit`。`truncated:true` 表示轨迹事件只提供预览。完整证据来自原始报告或导出的轨迹。直接 API 调用及结果会记录为 `plugin:eda-api/call` 和 `plugin:eda-api/result` 审计事件。

创建会话和调用工具时提供 `Idempotency-Key`。使用相同键和相同参数重试工具调用会返回原有操作，参数不同时返回 HTTP `409`。原会话删除后，新任务需要新的创建键。Host 每次只接受同一会话中的一个直接 API 操作，并避免与正在运行的模型轮次冲突。

HTTP `202` 表示已受理。轮询直到状态为 `succeeded`、`failed`、`cancelled` 或 `interrupted`。遇到 `waiting_for_user` 时转交问题。检查 `result.isError`，并独立查阅运行的验收报告。HTTP 连接关闭后操作仍可继续。取消 API 操作会发出协作式取消请求。停止独立 EDA 运行时使用 `eda_cancel`，再核对最终状态。

Host 重启后，先用会话快照、`eda_state` 和 `eda_runs` 核对处于 `interrupted` 的操作，再提交后续工作。操作状态会持久化，中断的调用需要客户端决定如何继续。操作记录保存在连接文件同目录的 `operations/` 下。直接 API 请求体上限为 256 KiB，操作时限为 24 小时，单个工具可有更短的时限。

<a name="relay-human-confirmation"></a>

### 转交用户确认

工具操作返回 `waiting_for_user` 时，将完整问题及范围展示给用户。使用返回的 `question.id` 和问题实际包含的答复字段。收到用户实际回复后，才能将 `humanConfirmed` 设为 `true`。

```json
{
  "questionId": "<current-question-id>",
  "humanConfirmed": true,
  "answer": {
    "answers": [{"id": "<question-item-id>", "selected": ["<user-selected-option>"]}]
  }
}
```

将请求体保存为 `answer.json`，随审批凭据发送。

```bash
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --method POST --path "/v1/operations/$OPERATION_ID/answer" --human-answer --body-file answer.json
```

变更需求时调用 `task_revise`，在顶层 `humanRequest` 中提供用户的实际请求，设置 `humanConfirmed:true`，并附上审批凭据。将相关原话填入 `arguments.user_quote`。转交时保留用户的拒绝或修改意见。若问题状态已过期，重新读取操作状态。

### 执行设计与查阅报告

1. 用 `project_list`、`project_read` 和 `project_search` 检查设计输入。用 `project_prepare` 进行工程准入，用 `eda_preflight` 检查目标环境。受限工具的可用性取决于工作模式和确认状态。
2. 调用 `task_propose` 提交设计范围、接口、时钟周期、验收策略和执行目标。本机快照使用 `task_source` 返回的来源对象，Git 基准用例提供 HTTPS 仓库地址和完整提交哈希。选择设计子目录时，两个调用使用相同的 `project_path`。
3. 转交任务确认。用实现配置或必需的设计输入调用 `eda_begin`。用 `eda_flow_profiles` 列出可用流程配置。内置 ORFS 流程可以在本机或已确认的 SSH 目标执行。
4. 使用 `eda_advance` 执行一步，或用 `eda_autopilot` 批量推进。运行期间用 `eda_status` 和 `eda_state` 查看状态。外部修复决策需要在 `eda_review` 中引用当前尝试的证据，并另行提交下一个执行动作。
5. 使用 `eda_verify` 进行独立验收。用 `run_summary`、`eda_report` 和 `eda_evidence` 查看判定、范围、测量结果和证据引用。用 `eda_reverify` 检查符合条件的现有产物。

任务默认采用 `physical-signoff`。选择 `functional-and-physical` 可以要求冻结功能测试台或参考实现。需要保持 SDC 时设置 `sdcPolicy:"fixed"`。可通过 `definition.execution.cost_budget` 设置预算限制和最终验收预留量，用 `task_budget` 查看累计消耗，用 `task_attempts` 查看尝试台账。[验收与修复策略](REPAIR_POLICY.md) · [流程配置与适配器](FLOW_ADAPTERS.md)

通过 `eda_recover({run,resume:true})` 重连符合条件的运行，或复用已验证的检查点。调整参数并重新启动前查看 `eda_repair_policy`。布线探针会留下诊断证据，验收使用正式运行的独立判定。[SSH 执行与恢复](SSH_BACKEND.md) · [适配器诊断](FLOW_ADAPTERS.md#diagnostics)

支持 `run` 参数的状态与证据工具接受会话拥有的运行 ID 或标签。用 `eda_evidence` 查找阶段指标、时序、DRC、LVS 或电气问题，用 `eda_read` 或 `eda_present` 阅读或展示返回的证据引用。大型文本报告支持使用 `offset`、`limit` 和 `nextOffset` 按字节分页。覆盖不完整或文件完整性校验失败时，查看原始报告。[工作台恢复](REPAIR_POLICY.md#recovery)

## 操作员 API

`/v1/ui/` 请求同时需要 Bearer 与操作员凭据。通过能力接口查看具体的方法名称和参数规范。业务调用可由后台 Host 处理。需要操作可见界面的任务要求桌面窗口已就绪。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /v1/ui/capabilities` | 列出业务 RPC、流、原生桌面方法和参数规范 |
| `GET /v1/ui/tool-catalog?sessionId={id}` | 读取所选对话的工具目录 |
| `POST /v1/ui/call` | 发送单次请求调用业务接口 |
| `POST /v1/ui/streams` | 打开事件流、会话跟踪流或双向流 |
| `GET /v1/ui/streams/{id}?cursor=0` | 读取已排队的帧 |
| `POST /v1/ui/streams/{id}/input` | 发送双向流输入或结束输入 |
| `DELETE /v1/ui/streams/{id}` | 释放流 |
| `POST /v1/ui/desktop` | 提交原生桌面任务 |
| `GET /v1/ui/desktop/jobs/{id}` | 轮询原生桌面任务状态 |
| `GET /v1/ui/execution-timeline?sessionId={id}&runId={id}` | 读取执行事件。省略 `runId` 时使用对话的默认运行 |
| `GET /v1/ui/environment-check`, `POST /v1/ui/environment-check` | 读取或执行运行环境自检。`sessionId` 可选 |
| `GET /v1/ui/execution-target`, `POST /v1/ui/execution-target` | 读取、测试或保存执行目标 |
| `POST /v1/ui/ssh-evidence` | 查看 SSH 运行的证据或请求传输产物 |
| `GET /v1/ui/file?path={absolutePath}` | 读取允许访问的文件内容。用 `HEAD` 读取响应头 |
| `POST /v1/maintenance/session-evidence` | 预览或清理已删除会话拥有的证据。指定 `sessionIds` 和 `execute:false` 预览，经确认后才使用 `execute:true` 删除 |

### 业务调用

向 `/v1/ui/call` 发送包含 `endpoint` 和 `args` 的请求体。所有调用都要带上 `Idempotency-Key`，包括读取请求。JSON 返回 `{ok:true,value:...}` 或 `{ok:false,error:{code,message,details}}`。即使 HTTP 返回 `200`，也要检查 `ok`。请求体上限为 64 MiB。

例如，将以下内容保存为 `workspace.json`，用于注册现有的设计目录。

```json
{"endpoint":"workspace/create","args":{"request":{"path":"/absolute/path/to/design"}}}
```

```bash
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --operator --method POST --path /v1/ui/call --key register-design-001 --body-file workspace.json
```

在 `session/create` 中使用返回的 `workspace.workspaceId`，在 `session/prompt` 中使用返回的 `sessionId`。以下每一行是独立请求，需要独立的幂等键。

```jsonl
{"endpoint":"session/create","args":{"request":{"workspaceId":"<workspace-id>"}}}
{"endpoint":"session/prompt","args":{"request":{"sessionId":"<session-id>","requestId":"message-001","mode":"queue","content":[{"type":"text","text":"Review post-route timing and identify the lowest-slack paths."}],"clientTimeZone":"UTC"}}}
```

`mode:"queue"` 将请求加入队列，`mode:"steer"` 调整当前轮次。内置 Agent 使用对话所选模型。用 `session/follow` 或 `session/page` 查看进度。已受理的提示词仍可能在排队或执行中。

用 `workspace/*` 和 `session/*` 操作工程与对话，用 `directoryPicker/*` 和 `workspaceFiles/*` 操作授权范围内的文件，用 `fileUploads/upload` 上传附件，用 `llm/*` 和 `settings/*` 访问支持的配置。能力目录还描述终端、后台任务、目标、插件和调度方法。删除工作区将永久移除其中的对话及其运行产物，并保留工程源码目录。

### 流与界面确认

向 `POST /v1/ui/streams` 提交对应的 `{endpoint,args}` 以打开流。例如，使用 `{"endpoint":"$events","args":{}}` 订阅用户问题，或为 `session/follow` 提供 `args.request.address:{kind:"session",sessionId:"..."}`。首次轮询用 `cursor=0`，之后使用返回的 `nextCursor`。每次最多返回 100 帧 `{cursor,value}`，事件内容位于 `value`。

`$events` 流的 `ready` 帧提供 `clientId`，`waterfall` 帧提供事件名称、`eventId` 和当前请求。将请求转交用户，再使用新的幂等键返回用户的实际答复。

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

对于 `approval/request`，根据用户决定提交 `allowed-once` 或 `rejected`。`outcome.kind:"next"` 将请求转交下一个监听器。用 `userQuestions/answer` 回答已转至后台的问题。两种答复方式都要求操作员凭据及 `humanConfirmed:true`。直接工具操作的问题使用[独立审批接口](#relay-human-confirmation)。

对于 `terminal/attach` 等双向流，按能力目录的参数规范发送输入。终端输入的 `sequence` 在每次连接时从 1 开始递增。确认收到回执或拒绝信息后再继续输入。发送 `{end:true}` 结束流输入，用 `terminal/close` 关闭终端。

Host 最多支持 32 条流，连续两分钟未轮询时释放流。每条流最多保留 1,000 帧或 4 MiB。收到 `409 STREAM_GAP` 时重新打开流并获取完整基线。收到 `410 STREAM_GONE` 时获取新的流 ID。关闭事件流会放弃通过该流答复的权限。

### 原生桌面任务

向 `POST /v1/ui/desktop` 发送唯一的 `Idempotency-Key`，请求体包含 `method` 与 `arguments`。回执提供 `jobId` 和 `poll`。轮询至状态变为 `succeeded`、`failed` 或 `interrupted`，再检查结果。Host 重启后先重新发现连接，再轮询已保存的任务 ID。

```json
{"method":"view-state","arguments":{}}
```

将请求保存为 `view.json`，按以下方式提交。使用响应中的 `poll` 路径发起 GET 请求。

```bash
node desktop/scripts/agent-api.mjs --connection "$CONNECTION" --operator --method POST --path /v1/ui/desktop --key inspect-view-001 --body-file view.json
```

| 领域 | 方法和常用参数 |
| --- | --- |
| 产品与窗口状态 | `bootstrap` 返回产品名称和版本，`view-state` 返回当前面板和运行，`window-state` 返回窗口尺寸和位置，`set-window({focus:true})` 显示并聚焦窗口 |
| 导航 | `navigate({panel:"workbench",sessionId,runId,tab:"overview"})` 打开会话拥有的运行。工作台包括概览、规范、流程、问题、优化和历史页签。使用能力目录发布的页签 ID |
| 对话与轨迹 | `conversation-action` 读取或准备草稿、控制对话视图和查找工具调用。`trajectory-action` 控制页面、时间线和检查器。`export-trajectory` 返回已脱敏的 JSONL 或 Markdown。分享前仍需检查工程内容 |
| 概览、报告与版图 | 通过 `workbench-action` 执行 `focus-section`、`report-open`、`layout-open`、版图图层与热力图操作或 `stage-open`，可用目标取自参数规范。用 `read-workbench-summary` 和 `sessionId`、可选的 `detailRunId` 获取运行数据 |
| 证据与授权文件 | `read-workbench-file`、`list-workbench-files`、`read-workbench-bytes` 读取会话拥有的运行证据。`project-file-tree`、`read-design-input`、`file-viewer`、`right-sidebar` 提供工程文件或当前预览 |
| 流程与优化 | `workbench-action` 打开时间线事件和诊断。`compare-runs`、`optimization-stage`、`optimization-plan` 展示口径一致的证据和已验证选项。`stop-workbench-run` 停止指定会话拥有的运行 |
| 配置 | `environment-check`、`execution-target`、`manual-library`、`settings-state` 和 `save-settings` 提供配置入口。`set-locale` 选择语言，`set-appearance` 更新保存的主题 |
| 数据与维护 | `storage-info` 显示配置目录。`delete-session` 永久删除对话及其归属证据。`restart-host` 重启底层服务 |
| 截图 | `capture` 按实际窗口像素返回 PNG，字段包括 Base64 编码的 `data`、`mediaType`、`width` 和 `height`。由客户端保存返回的字节 |

桌面自动化可以先检查 `bootstrap` 和 `view-state`，再通过文档列出的导航和工作台方法选择目标会话并验证最终界面状态。用 `capture` 获取截图。在方法支持时传入明确的路径，并由客户端保存导出内容。系统对话框和账号认证可能需要用户操作。

### 回执与错误

只有请求完全相同才能复用业务或原生调用的幂等键。读取最新状态时使用新键。用相同键重试时，返回已记录的结果或任务 ID。请求体冲突返回 `409`。发生 `UI_CALL_INTERRUPTED` 或桌面任务中断时，先查看实际状态，再决定是否重试。`ui-receipts/` 和 `desktop-jobs/` 可能含有对话和文件数据，应与配置目录一并保护。

HTTP 错误格式为 `{"error":{"code":"...","message":"..."}}`。常见状态包括无效输入 `400`、Bearer 凭据缺失或无效 `401`、凭据或来源受限 `403`、资源不存在 `404`、状态或键冲突 `409`、请求体过大 `413` 和达到并发上限 `429`。异步操作的最终结果或错误在操作或任务回执中读取。
