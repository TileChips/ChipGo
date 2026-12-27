# ChipGO architecture

[中文说明](#系统架构) · [Documentation](docs/README.md) · [Contributing](docs/CONTRIBUTING.md)

ChipGO Desktop starts a private DeepSeek Harness (DSH) Host. The Agent and Workbench plugins connect a conversation to an EDA project. A separate supervisor keeps the run alive independently of the Host. The verifier evaluates the generated files against the confirmed task.

![Desktop plugins and DSH, ChipGO Core, the Runner and the EDA execution flow](docs/images/chipgo-architecture.svg)

## Source map

| Component | Responsibility | Entry points |
| --- | --- | --- |
| [Desktop](desktop/) | Electron windows, application profiles, credentials, local API and native operations | [Startup](desktop/src/main.cjs), [IPC](desktop/src/ipc/registry.cjs), [Host services](desktop/src/agent-host.cjs) |
| [DSH runtime](desktop/runtime/dsh/) | CLI, Cordis and upstream plugins installed from a dedicated lockfile | [Manifest](desktop/runtime/dsh/package.json), [staging](desktop/scripts/stage-dsh-runtime.mjs) |
| [Agent](plugins/dsh/agent/) | Session binding, tool permissions, task admission and recovery | [Plugin](plugins/dsh/agent/host.mjs), [tools](plugins/dsh/agent/src/tools/), [run control](plugins/dsh/agent/src/runs.mjs) |
| [Workbench](plugins/dsh/workbench/) | Project views, reports, layout and settings | [Desktop client](plugins/dsh/workbench/src/client.jsx), [Community client](plugins/dsh/workbench/src/community.jsx), [native bridge](plugins/dsh/workbench/src/bridge.js) |
| [Core](core/) | Task state, constraints, optimization and policy | [Public API](core/src/index.mjs), [contracts](core/src/contracts/), [policies](core/src/policy/) |
| [Runner](engine/runner/) | Input snapshots, execution targets, subprocesses and persistent run records | [Public API](engine/runner/api/), [supervisor](engine/runner/supervisor.mjs) |
| [Python engine](engine/README.md) | Physical implementation, simulation, verification and reports | [Bridge](engine/chipgo_engine/harness_bridge.py), [verifier](engine/chipgo_engine/verify.py) |
| [Toolchain](toolchain/README.md) | Linux image, tool identities and deployment | [Dockerfile](toolchain/Dockerfile), [lock](engine/chipgo_engine/orfs-lock.json), [image selection](toolchain/runtime.mjs) |

## From a project to a verdict

1. Desktop starts the pinned Host with a separate Node runtime. The [profile](desktop/src/profile.cjs) owns the DSH home and workspace bindings. The Workbench uses DSH services and the preload bridge for native actions.
2. The Agent binds a request to the session and project. Core validates the task scope and budget. User confirmation fixes the requirements and target. The main agent controls changes and execution. Delegated analysis is read-only.
3. The Runner freezes the selected inputs and execution files. The supervisor starts the Python bridge and writes run state, heartbeats and action receipts. A reconnect checks the original inputs and checkpoints.
4. For local ORFS, trusted control scripts run on the host. Workers use separate Linux containers from one verified image without a mounted Docker socket. [SSH](docs/en/SSH_BACKEND.md) runs the flow on the selected server. [Registered adapters](docs/en/FLOW_ADAPTERS.md) define their own tools and verifier.
5. The independent verifier writes `verdict.json`. The Agent reads recorded results and the Workbench presents progress, metrics, reports and deliverables. A completed chat turn alone cannot establish acceptance.

## Dependency boundaries

- Core exposes `@chipgo/core` and its public subpaths. It has no Electron, DSH or Runner dependency. The Runner uses Core and the engine inventory.
- Both plugins share [contracts](plugins/dsh/shared/). Desktop supplies [Host services](plugins/dsh/agent/src/host-services.cjs) and the native bridge. Plugins do not import Desktop or each other. [Architecture tests](tests/architecture.test.mjs) and [plugin tests](tests/dsh-plugins.test.mjs) enforce these boundaries.
- Desktop packages a verified component set. Application updates and rollbacks apply to the complete installation. The [Community packages](plugins/dsh/README.md) run in user-managed DSH without the Desktop services or compatibility guarantee.

## 系统架构

ChipGO Desktop 使用独立的 Node.js、DSH 和配置目录。桌面端负责窗口、凭据、安装和原生操作。Agent 插件负责会话、工具授权与任务控制，Workbench 插件负责展示工程、运行、报告和版图。两者通过共享契约与宿主交互。上表列出了各模块的源码入口。

1. 用户在会话中确认设计目标、可修改范围和执行位置。Core 校验任务约束与预算。主智能体负责修改和执行，子智能体只做只读分析。
2. Runner 冻结设计输入和执行文件，启动独立的监督进程。运行状态、心跳与操作回执用于 Host 重启后的[运行恢复](docs/zh/REPAIR_POLICY.md)。
3. [本机执行](docs/zh/EDA_ENVIRONMENT.md)由宿主机上的 Python 协调，同一镜像启动的隔离容器负责实现、仿真和物理检查。[SSH 执行](docs/zh/SSH_BACKEND.md)使用确认的远端主机。[自定义流程](docs/zh/FLOW_ADAPTERS.md)由注册表定义工具与验收器。
4. 独立验收器检查交付物并写入 `verdict.json`。工作台按会话读取指标、日志和验收结果。对话结束后仍需检查实际运行状态。

Core 独立于 DSH、Electron 和 Runner。插件按各自的入口构建，桌面安装包按已验证的组件组合更新和回退。[社区插件](plugins/dsh/README.md#社区版安装)沿用用户自己的 DSH 服务和权限配置。[更新 DeepSeek Harness](docs/zh/HARNESS_UPGRADE.md)
