# 系统架构

适用于 ChipGO v0.1.0。三个桌面平台共用同一工作台、Host、任务合同与验收逻辑。各平台的托管环境为 EDA 工具提供各自的执行入口。

```text
自然语言任务与工程文件
    ↓
DeepSeek Harness 对话与 ChipGO EDA 插件
    ↓
任务合同、工作副本与输入准入
    ↓
持久执行器与平台运行环境
    ↓
报告与交付物
    ↓
独立验收与工作台
```

## 源码地图

ChipGO Desktop 是主要入口。按要改的功能找到对应目录。

| 想修改的功能 | 入口 | 职责 |
| --- | --- | --- |
| 窗口、设置、凭据与更新 | [desktop/src/main.cjs](../../desktop/src/main.cjs) | Electron 启动受管 DSH，向工作台提供原生桥 |
| 打包、安装与本地控制 | [组件](../../desktop/tooling/components.mjs) · [安装](../../desktop/tooling/setup.mjs) · [本地 API](../../desktop/tooling/local.mjs) | 仅供源码脚本使用。旧版 Studio 及技能库归入 `desktop/compat/` |
| Desktop 宿主能力 | [Host API](../../plugins/dsh/agent/src/host-services.cjs) · [桌面适配器](../../desktop/src/agent-host.cjs) | 在 DSH 加载插件前注入本地 API、会话删除、离线手册与试运行保护 |
| 插件共享代码 | [plugins/dsh/shared](../../plugins/dsh/shared/) | 项目规格、文件读取、会话标识与界面数据 |
| 工作台、面板与版图窗口 | [plugins/dsh/workbench](../../plugins/dsh/workbench/) | React 界面、DSH 客户端插件和版图查看器 |
| 智能体工具、会话与任务授权 | [plugins/dsh/agent](../../plugins/dsh/agent/) | 把 DSH 请求绑定到已确认的任务和工作区 |
| 设计状态、优化策略、预算和验证规则 | [core](../../core/) | 通过 `@chipgo/core` 公开接口供插件和 Runner 使用 |
| 任务准入、调度、取消与恢复 | [engine/runner](../../engine/runner/) | 管理执行快照和独立 Supervisor 进程 |
| 综合、布局布线、仿真和验收 | [engine/chipgo_engine](../../engine/chipgo_engine/) | Python 引擎、工艺平台、工具调用与独立验证 |
| 镜像与工具链清单 | [toolchain](../../toolchain/) | 固定工具版本、镜像和发布资源 |

跨模块改动从公开入口开始。Desktop 通过 [Agent 接口](../../plugins/dsh/agent/desktop.cjs) 和 [Workbench 接口](../../plugins/dsh/workbench/desktop.mjs) 调用插件。所有原生 IPC 通道共用[来源与试运行校验](../../desktop/src/ipc/registry.cjs)。[桌面入口](../../plugins/dsh/workbench/src/client.jsx)和[社区入口](../../plugins/dsh/workbench/src/community.jsx)共用会话导航与结果展示。桌面专属设置、更新和应用外观由桌面入口加载。

构建和检查脚本通过 [Agent 工具入口](../../plugins/dsh/agent/tooling.mjs)、[离线回放](../../plugins/dsh/agent/replay.mjs)和 [Workbench 工具入口](../../plugins/dsh/workbench/tooling.mjs)访问插件。旧版 Studio 有独立的[响应恢复入口](../../plugins/dsh/agent/compat.mjs)。这些开发接口不在运行时包的导出表中。

[Core 策略](../../core/src/policy/requirements.mjs)判断时钟约束、验收标准和物理输入是否符合已确认的任务。[Runner](../../engine/runner/task.mjs)读取输入，校验成功后再保存冻结记录。

新增工具时，在 [Agent 工具目录](../../plugins/dsh/agent/src/tools/)选择对应流程，在[工具策略表](../../engine/runner/tool-policies.mjs)声明权限和可见性。Agent 只引用 [Runner 公开导出](../../engine/runner/package.json)指向的文件，源码、独立 Supervisor 和打包后的文件布局一致。会话 ID 的比较统一使用[共享函数](../../plugins/dsh/shared/session-id.cjs)，原始标识和磁盘目录保持原样。

[Agent 服务](../../plugins/dsh/agent/src/services/)处理资源准入、任务提案、修订与恢复。[验收读取](../../plugins/dsh/agent/src/results/)直接读取指定尝试的判定。工作台的[页面](../../plugins/dsh/workbench/src/panels/pages.jsx)、[命令](../../plugins/dsh/workbench/src/commands/)和[报告阅读器](../../plugins/dsh/workbench/src/reader/)负责交互。

Runner 将[变更规划](../../engine/runner/api/planning.mjs)和[结果读取](../../engine/runner/api/results.mjs)分开。内部命名用 `results` 表示实测结果，`verdict` 表示验收判定，`reports` 表示分析报告，`artifacts` 表示生成文件，`logs` 表示命令日志。既有工具 `eda_evidence`、API 路径、存储字段与运行目录内的历史文件名保持兼容。旧的 `@chipgo/runner/evidence` 导出仅供已有调用方使用。

在仓库根目录执行 `npm ci`。按[源码启动说明](../../README.zh.md#从源码启动桌面应用)准备解析组件后，执行 `npm run dev`。`npm run test:structure` 检查模块边界，`npm run test:core` 独立打包并验证 Core，`npm run check` 运行源码检查。

按改动范围运行 `npm run test:runner`、`npm run test:agent`、`npm run test:workbench` 或 `npm run test:desktop`。Python 引擎使用 `npm run test:engine`，工具链集成使用 `npm run test:integration`，独立社区包使用 `npm run test:community`。默认 `npm test` 仍覆盖各模块的可移植测试。

在根目录运行 `npm run test:structure` 可检查静态导入和 CommonJS 依赖环。对仓库和 `engine/chipgo_engine` 分别生成 Archify 报告后，可运行 `npm run check:complexity -- <系统报告的raw-facts.json> <引擎报告的raw-facts.json>`。本地检查会核对已分析的源码内容，要求 JavaScript 和 Python 函数的圈复杂度分别低于 80 和 70。CI 无需安装 Archify。

在根目录运行 `npm run perf:workbench -- --check` 测量两种工作台客户端包和合成历史记录。完整列表读取运行元数据，按 ID 去重、按时间排序后只为前 100 条整理报告。列表最多缓存 2048 条排序与去重所需的记录头，每次核对运行与状态文件，可见行重新读取完整内容。指定运行的进度轮询绕过缓存，直接查看该会话的活动和归档目录。脚本分别生成 10、100、1000 条记录，预热后报告三次读取的中位耗时。CI 检查包大小和返回数据量，耗时供同机比较。该测试不启动 EDA 流程。

开发依赖由根目录工作区管理。桌面端按 `desktop/runtime/dsh/package-lock.json` 在独立目录组装 DSH，使用自己的配置和插件。工作台与 Agent 各有版本，发行时验证整套组件。Agent 和工作台都不直接导入桌面源码。用户自装 DSH 可使用[社区版插件](../../plugins/dsh/README.md#社区版安装)，其他插件与自定义配置可能导致冲突，项目不保证可靠性或兼容性。详见 [Harness 升级](HARNESS_UPGRADE.md)。

`desktop/eda/engine.py` 保留原工作区入口，`desktop/eda/.runtime/` 继续保存任务记录、缓存和产物。源码在 `engine/chipgo_engine/`，安装包继续使用经过校验的独立引擎目录。新增任务还会记录 Supervisor 实际使用的 Runner 和 Core 代码摘要。依赖变化时同步更新[执行文件清单](../../engine/runner/execution-files.json)，结构测试会比对实际依赖图。旧记录按原有字段核对执行快照和组件摘要。若执行代码不匹配，仍可查阅历史结果，恢复执行需要匹配的版本。

### 运行时目录

| 路径 | 用途 |
| --- | --- |
| `desktop/src/runtime/` | 桌面端管理运行时组件的源码 |
| `desktop/runtime/dsh/` | 随仓库维护的 DSH 生产依赖和锁文件 |
| `desktop/.runtime/` | 本机暂存的运行时、工具和构建产物 |
| `<工作区>/desktop/eda/.runtime/` | 各工作区独立的会话、运行记录与验收记录 |

Desktop 通过 [Runner 运行时入口](../../engine/runner/api/runtime.cjs)读取发行信息、引擎清单和 Docker 配置。原生任务从主机 PATH 选择 Python 3.11 或更高版本，容器任务使用容器内的解释器和路径。源码测试版和安装版使用各自的配置及工作区。

### 从执行请求到界面

1. [执行桥](../../engine/chipgo_engine/harness_bridge.py)检查权限和执行状态，再分派具体动作。[物理流程](../../engine/chipgo_engine/physical_flow.py)选择后端并读取指标。[阶段定义](../../engine/chipgo_engine/flow-stages.json)供引擎、时间轴、优化和导航共用。导航单独保留验证入口，旧记录沿用原有阶段顺序。
2. [脚本入口](../../engine/chipgo_engine/script_flow.py)选择[本地适配器](../../engine/chipgo_engine/script_adapter.py)或继承它的 [SSH 适配器](../../engine/chipgo_engine/ssh_flow.py)。移动 Python 文件时，核对引擎清单、注册流程的源码清单与远程工作包。引擎的循环依赖检查包括函数内导入。
3. Agent 扫描[持久运行目录与心跳](../../plugins/dsh/agent/src/durable-runs.mjs)，再[整理验收记录和进度](../../plugins/dsh/agent/src/read-model.mjs)。工作台[阅读器](../../plugins/dsh/workbench/src/reader/report-reader.jsx)负责操作与选择，[视口](../../plugins/dsh/workbench/src/reader/use-report-viewport.js)按文件版本管理分块缓存，[行索引](../../plugins/dsh/workbench/src/reader/reader-model.mjs)处理折叠与搜索。
4. Desktop 和 Community 复用[工作台页面](../../plugins/dsh/workbench/src/client-surface.jsx)。缺少兼容的原生桥时，用户可从浏览器侧栏打开工作台，原生操作保持关闭。推荐使用独立桌面版。自行安装到 DSH 的插件按尽力支持，第三方插件和自定义配置可能影响行为。

## 应用与执行边界

Electron 启动使用独立 Node 运行时的本机 DeepSeek Harness Host。Host 向会话提供规划、技能、问答及轨迹，EDA 插件按会话隔离项目文件和工具操作。工具调用经准入后交由持久执行器处理。恢复时读取同一份运行记录，继续核对冻结输入、阶段收据与检查点。

桌面版通过三个独立目录装配。`host-runtime` 提供 Node，`dsh-runtime` 提供按独立锁文件安装的 CLI、Cordis 和官方插件，`chipgo-workbench` 提供带版本声明的工作台和版图查看器。Electron 负责窗口、凭据和原生操作，工作台通过原生桥访问这些能力。Host 和 CLI 共享同一套 DSH 服务。系统全局安装的 DSH 不参与桌面启动。

组件可独立构建。发布时按经过验证的版本组合签名，升级与回退仍以整套桌面为单位。上游检查和兼容适配流程见[更新 DeepSeek Harness](HARNESS_UPGRADE.md)。

| 平台 | 托管执行位置 | 调用边界 |
| --- | --- | --- |
| Windows 11 x64 | Docker Desktop | 通过本机 Docker 引擎运行按摘要锁定的 Linux amd64 容器 |
| Ubuntu 26.04 LTS Desktop x64 | 本机 Docker | 使用本机 Linux 引擎，或自动配置 rootless Docker |
| macOS Apple Silicon | Docker Desktop | 通过本机 Docker 引擎运行按摘要锁定的 Linux amd64 容器 |

各平台保留参数数组边界，共用按摘要锁定的实现工具与独立验收。三平台都可以在工作台选择已配置的 SSH 后端。[本机环境](EDA_ENVIRONMENT.md) · [SSH 后端](SSH_BACKEND.md)

## 只读协作与统一执行

标准、前端设计、后端实现和优化收敛模式复用 DSH 的子智能体、消息和 Agent Team 看板。新会话默认开启团队功能，可在原生 Agent Team 开关中关闭。开启后仍由主智能体按需委派。普通问答、常规步骤和单项故障默认直接处理。可以明确要求“请让时序和物理两个子智能体独立分析当前失败的验收报告，先汇总证据，不做修改”。

主智能体创建并领取看板任务，用 `subagent` 发起独立分析，或用 `subagent_fork` 让分析者继承对话上下文。看板本身不会启动分析。默认只允许一层委派，最多同时运行三个子智能体。ChipGO 根据当前验收失败项建议时序与 DRV、布局布线与物理验证、RTL 或 PPA 专项，也支持独立复核。主智能体收齐结果后核对版本、快照、运行和证据，处理冲突并关闭任务。检查点选择、改参、实验、运行控制和验收统一留给主智能体，仍执行原有审批和独立验证。

- 内置 ORFS 任务经用户确认后才开放委派。规划模式、只读访问、关闭团队或仅剩交付预算时暂停委派。尚未准入时只能查看确认版本的工作副本和看板。
- 准入后，主智能体先用 `design_summary` 打开设计状态。子智能体可读取快照、指标、图、版图及所属运行的证据。报告查询不会恢复失联进程。子智能体不能执行命令、写文件、提交假设、修改看板或继续委派。
- Host 以 DSH 实时父子关系、会话、工程、任务版本及需求摘要验证授权。版本或摘要变化后，旧委派失效，需要新建分析。子智能体用量计入主任务的诊断开销，同步为并发请求预留输出额度。输入用量和费用取决于模型服务返回的计量数据。

## 运行状态与验收

一次独立验收失败会留下该尝试的真实证据。仍可恢复的执行器等待失败评审，再根据任务预算接受合法的参数修复或输入重新准入。验收通过后完成运行并关闭桥接执行器。启动失败、取消和执行器失联分别记录，Host 重连后读取持久状态。

工作台读取实际指标、报告和产物。工具退出码与模型叙述不构成验收。缺失指标保持未知。功能验收会冻结自检测试台、递归引用的文字量 include 和数据文件约定。将每条文字量 include 放在独立行，并明确把所需文件纳入设计准入。单独编译的验证库可使用维护者验收包。自检结果应按实际覆盖范围解读。[验收与修复策略](REPAIR_POLICY.md)

## 启动与权限

安装包记录 Host 运行时的版本、架构和 SHA-256。应用在轻量启动页上显示工具链和 Host 的就绪进度。本地 API 只监听回环地址并校验凭据。原生 IPC 只接收当前窗口所拥有的 Host 主框架发来的请求。版图和报告读取先解析真实路径，再核对运行与尝试的归属。

独立工作副本、输入哈希与检查点收据限定修复范围。对不受信任的设计或有独立评测要求的任务，请使用专用环境，将固定验收逻辑置于智能体无法修改的位置。[本地 API](AGENT_API.md) · [安全策略（英文）](../SECURITY.md)

## 单智能体设计状态

Host 在内置 ORFS 任务确认和输入准入后启用 `core`。同一个智能体通过 `design_summary`、`design_metrics` 和设计图谱查询工具读取当前设计、时序路径、拥塞和版图证据。签核时提取设计图谱，优先使用综合 JSON，在可用时从 Yosys 映射网表补充 RTL 来源。时钟分析只覆盖时序报告展开的分支。后台导出的版图和分层拥塞数据可能稍后到达，缺失数据不能当作零值或验收结论。

SQLite 和追加日志按会话、任务版本和需求摘要隔离。智能体可通过 `design_summary` 查询预算和反馈，工作台按选定的交付记录展示产物。

`hypothesis_propose` 记录证据、预期改善和约束。对已封存的受监督物理任务，`experiment_fork` 可在重跑权限和预算内从兼容检查点执行一个指定实验。补齐证据时保留旧结论并更新当前评价。缺少目标指标的候选不进入相应的前沿。正式交付要求独立验收，`experiment_compare` 比较可比指标，`baseline_promote` 核对原始基线和当前交付。通过实验生成的候选还需要满足该实验的预期增益和约束。报告和产物绑定选定的运行、尝试及快照。
