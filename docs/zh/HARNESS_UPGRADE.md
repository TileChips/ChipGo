# 更新 DeepSeek Harness

ChipGO 的 EDA 工具、执行状态、审批、故障恢复和工作台由项目维护。升级时只在独立源码副本和测试配置中操作，保留原源码、锁文件、Node、依赖和源码版会话的回退点。禁止启动、写入或借用正式版配置。旧版会话在新版首次写入前做好备份，不能假设旧版能读新版会话。

## 上游监测和原版能力检查

在 `desktop/` 运行 `npm run --silent harness:report`，查看锁定版本、开发和生产依赖数量、上游适配文件和独立客户端覆盖。`adapters` 按清单中的 SHA-256 将开发依赖分为原始、已适配、未知和缺失四组。新构建只对独立运行时应用 DSH 适配，开发依赖应保持原始状态。从旧分支切换后，如果开发依赖已经被改写，先在隔离副本中按锁文件重新安装。未知或缺失文件返回非零退出码。

`Desktop Harness compatibility` 工作流每天 UTC 02:17 查找高于当前锁定版本的最新正式版和预发布版。当前锁定预发布版时，还会单独检查同一版本、同一预发布系列的更新，避免 RC 覆盖 alpha 修复。也可以手动指定一个已发布的精确版本复测。工作流仅有仓库读取权限，安装时禁用生命周期脚本。每个候选版本的作业摘要和保留 14 天的 JSON 报告会列出开发依赖、生产锁文件和客户端声明三项独立静态检查（`staticChecks`）。依赖尚未成功解析时请查看作业日志。工作流不会自动刷新摘要、更新仓库或发布。新增或变更的字段均需人工复核，版本列表、依赖解析或检查失败时先查看作业日志。

候选报告的 `conflicts.development` 和 `conflicts.runtime` 列出所有不符合根版本要求的服务及嵌套包。先在副本中同步 `desktop/package.json` 与 `desktop/runtime/dsh/package.json`，重新解析两份锁文件。再对照 `clients` 中的本地清单路径与上游注入接口，逐个检查 `adapters` 中变动的源文件。预览在内存中运行当前仓库的文本变换，不执行候选代码，不写入候选文件。锚点消失可能代表上游已修复，也可能是结构变化。标为 `review-removal` 的空变换需要核对原版行为后再删除。静态比较通过后仍须单独跑原版与受管回归。

在两份隔离副本中按下文准备基线与候选依赖。两份都必须停在客户端构建之前。基线目录中执行以下命令，`CANDIDATE` 指向候选副本的 `desktop/` 绝对路径。

```sh
npm run harness:check
npm run --silent harness:report -- --compare "$CANDIDATE"
node scripts/harness-version.mjs --check-install "$CANDIDATE"
```

`changed` 包含上游文件、客户端注入声明及 CLI、Cordis 关键元数据的差异。`versions` 列出变化的包，`missing` 列出缺少的必需输入。比较命令会用当前分支的客户端覆盖清单核对候选版本的 `dsh.client` 声明。依赖冲突或声明不匹配时，`validationError` 会记录原因，`review.blocked` 置为 `true`，命令返回非零并保留文件差异。报告只读取数据。即使差异为空，仍需运行行为测试。

`harness:check` 和工作台构建前的版本检查会拒绝缺失绑定的安装。报告中的 `selectors.checked` 统计工作台引用的 DSH 私有类名。`selectors.missing` 按客户端包列出未找到的类名，有缺失时命令返回非零。比较模式还用 `selectors.added` 提示新增的疑似 CSS 模块类名。检查只读取候选包的文本，无法证明元素的层级、样式或交互兼容。

优先使用 DSH 提供的插槽和稳定属性。需要引用私有类名时，在 [DOM 适配表](../../plugins/dsh/workbench/src/dsh-dom.mjs)维护客户端和前缀，JS 使用 `dshDom`，CSS 使用 `.dsh-layout__frame` 这样的别名。升级后在仓库根目录执行 `npm run build`、`npm run test:workbench`，再从 `desktop/` 运行以下用例，覆盖无桥接入口、会话首页、侧栏和设置。

```sh
npx playwright test tests/dsh-client-plugin.spec.js tests/dsh-conversation-layout.spec.js tests/sidebar-collapse.spec.js tests/appearance.spec.js --workers=1
```

在已审阅的副本中运行 `npm run --silent harness:probe`。该命令在临时 Home 中分别检查实际工具守卫、模型请求隔离和工作区停止重试。`cleanTree` 仅反映清单中监测的上游适配文件，不能替代整包核验。必须是原始安装且三项能力全部通过，命令才返回 0。`0.4.0-alpha.1` 的原始安装中 `promptIsolation` 失败，保留提示组装适配。构建后用 `node --test tests/harness-compat.test.js` 验证受管运行时的实际行为。未知文件必须先审阅，禁止据此跳过权限检查。

## 分层回归

1. 比对阶段的 `review.blocked` 汇总缺失输入、锁冲突、客户端声明差异和适配失败。`conflicts` 分列开发与生产依赖的冲突，`clients` 给出本地和上游声明，`adapters` 列出变动文件的试匹配结果。`review.priorityUI` 根据变更列出优先查看的场景。此阶段只读文件，行为与界面均标记为 `not-run`。
2. 人工审阅后，在隔离副本的 `desktop/` 运行 `npm run --silent harness:qualify`。静态检查通过后才在临时 Home 探测原版能力，构建独立运行时，并复测受管版本的提示隔离、工具确认和停止行为。只有已核对的 `0.4.0-alpha.1` 原版提示隔离缺口允许带着 `requires-prompt-adapter` 继续。受管测试失败仍会阻断。
3. 桌面端交付前加 `-- --ui` 运行全部六组界面用例。各组使用独立测试数据。若前一层失败，未执行层保持 `not-run`。标准输出为 JSON，详细日志输出到标准错误。

Community 另用仓库根目录的 `npm run test:community` 检查干净的 Web 配置。第三方插件与自定义配置可能改变行为，桌面版回归结果不适用于这些组合。

## 组件构建

以下命令均在 `desktop/` 中执行。开发依赖由仓库根目录的 `package-lock.json` 统一锁定。`runtime/dsh/` 使用独立的生产锁文件，工作区安装不会改写它。源码启动仍使用 `npm start`。首次组装会在临时目录执行独立的 `npm ci --ignore-scripts --omit=dev`，需要网络或已填充的 npm 缓存。开发副本需为两套依赖留出空间。

| 组件 | 版本来源 | 构建与检查 |
| --- | --- | --- |
| Node | `../.nvmrc` | 打包时写入 `host-runtime`，校验平台、架构与二进制摘要 |
| DSH CLI 和 Cordis | `runtime/dsh/package.json` 和同目录锁文件 | `npm run stage:dsh`，强制重建用 `npm run stage:dsh -- --rebuild` |
| 工作台 | `../plugins/dsh/workbench/package.json` | `npm run build:workbench` 单独生成插件及版图查看器 |
| ChipGO Core | `../core/package.json` 和同目录锁文件 | `npm run core:check` 在临时目录安装私有包，检查导入、读权限、契约和 SQLite 重启 |
| EDA Engine | `../engine/runner/engine-version.json`、`../engine/runner/engine-inventory.json` | 打包阶段生成 `eda-setup/engine-release.json`，`scripts/verify-package.mjs` 校验内置引擎及镜像身份 |
| 桌面组合 | `package.json`、预加载桥和受管 Profile | `npm run build:eda-client -- --verify-clean`，构建前后比较开发依赖 `@deepseek-ai` 下所有文件及 SHA-256 |

源码从 `.runtime/dsh-runtime`、`.runtime/chipgo-workbench` 加载，打包后两者分别位于 `resources/dsh-runtime`、`resources/chipgo-workbench`。Host、后台任务和桌面进程通过 `src/runtime/bindings.cjs` 将 ChipGO 模块的 DSH 和 Cordis 导入限定在受管运行时。打包时使用独立锁重新生成生产树，验证服务实例一致，防止依赖退回到开发目录。`receipt.json` 记录构建输入摘要及 `adapted` 标记。当前仍需受审阅的兼容适配和五个客户端覆盖。

工作台与 Shell 使用第 1 版原生桥。`chipgo.ui.disabledPanels` 仅允许隐藏 `metrics` 和 `run-details`，在设置里可以恢复默认。无兼容桥时隐藏本地文件选择、安装和凭据操作。面板显示选项不参与工具授权。独立构建用于组合验证，已签名的桌面安装包仍按整套发布和回退，禁止手动替换签名包内的文件。

## Core 和引擎的升级边界

`@chipgo/core` 的公开入口、`./api` 和 `./commands` 不依赖 DSH 或 Electron。契约使用 Ajv，更新依赖时需同步仓库根目录和 Core 的锁文件。`npm run check:source` 会通过单元测试运行独立打包检查。更新 DSH 后，重点验证下列两个接口。

- `../plugins/dsh/agent/src/core-binding.mjs` 从已确认且通过准入的任务读取会话身份、版本和需求摘要。检查 `design_summary` 的分页、预算和分析员只读权限。用户确认后、准入前仍需拒绝读取。
- `../plugins/dsh/agent/src/run-port.mjs` 绑定运行操作和 Host 保存的审批事实。`experiment_fork` 沿用现有幂等键。并发重试只能启动一次。Supervisor 就绪后、发送 `begin` 前再次检查审批、预算和取消信号。丢失响应时先查询 `eda_operation`。

安装版在各自数据目录的 `eda-environment/engines/<version>/<sha256>` 保留核验过的引擎，当前工作区固定在 `eda-environment/workspace`。引擎版本和应用版本分别维护。相同版本下不同文件摘要对应不同目录。升级时不要覆盖引擎目录，也不要移动旧任务的运行目录。源码版继续使用自己的工作区。

新任务的 `run.json` 保存 `components`，记录引擎、Supervisor、流程、镜像、工具链和 PDK 身份。恢复使用原运行的执行快照，并检查当前 Supervisor 和原记录是否匹配。Docker 本地镜像映射只在相同端点按原快照复核后使用。Linux 托管的 rootless Docker 按实例和已签名工具链的摘要定位套接字与容器数据，单独升级桌面端不会切换端点。原引擎缺失、快照变化或 Supervisor 不兼容时，先恢复匹配的组件。不要把运行记录指向新引擎。

旧安装按应用版本保存的历史会话保留原位置。在新托管工作区中，已核验的旧会话返回 `LEGACY_SESSION_READ_ONLY`，工作台可以查看既有证据和已生成的预览。无法确认来源时返回 `LEGACY_ENGINE_UNAVAILABLE`。新任务请新建会话。缺少组件身份的旧检查点不能作为新任务的执行快照。

## 桌面端的隔离和恢复

安装版从应用资源中选择私有 Node 和 DSH，启动前检查 Node 的平台、架构与 SHA-256，核对 CLI、timer、官方 Bundle 的版本和入口路径。Shell 按自身清单核对适配文件摘要，拒绝缺少提示词隔离适配的同版本原版 CLI。源码版沿用 npm 指定的 Node，直接启动时使用当前 Shell 选定的 Node。两者都不会自动改用全局 dsh。启动环境会清除外部 Node 注入选项和 DSH 配置覆盖，保留遥测退出设置。

桌面 Profile 保留普通设置。检测到外部插件行、额外插件包或异常部署路径时停止加载。用户可以取消启动，或选择备份并重置插件配置。备份保存在当前实例数据目录下的 `plugin-backup-*` 中，按原路径保存配置和已隔离的插件。该目录可能包含私有设置，不能直接上传。重置不迁移会话、工程和凭据。若实例根目录或 Profile 上级目录本身是符号链接，程序会拒绝沿链接操作，需先恢复独立目录。

## 桌面组件准入与试启

安装版在启动 Host 前重新计算 `component-set.json` 中六个组件的身份。表中每一行都参与组合校验。

| 组件 | 核对内容 |
| --- | --- |
| Shell | 桌面包、ASAR 及平台资源 |
| Runtime | Node、原生 ABI、DSH CLI、Cordis、锁文件与适配方式 |
| Host | 工具、插件、权限检查及 Host 入口 |
| Client | ChipGO 工作台与 Bridge 协议 |
| Core | 任务状态、执行契约与独立验收 |
| Engine | 执行脚本、Supervisor、固定镜像、工艺文件与工具链清单 |

包内记录的信任来自已验签的安装包。组件摘要覆盖有序相对路径、文件长度、权限和内容。组合 ID 还绑定目标平台、通道、版本和协议。相同内容重新签发时保留 ID，构建时间戳作为递增序号，包内记录默认有效期十年。Shell 和 Host 暂用应用版本号。缺失、混装、过期、无法识别的文件或版本倒退都会阻止启动。首次启动会读取整套资源，大量小文件会延长冷启动时间。

应用内更新仍交付完整安装包。关闭活动任务后，请沿用原安装路径。从另一目录同时运行两个安装包会让原有插件链接指向另一套资源，系统会拒绝这种配置。不要改动插件白名单或将多个实例链接到同一个数据目录。

1. 新组合首次接管旧数据时，桌面端锁定本实例，确认旧 Host 和运行已结束。未能确认的远端任务会推迟切换。首次接管没有组合记录的旧版会话也需要试启。
2. 当前实例的会话、Profile、偏好、操作回执和任务状态保存到 `activation-snapshots`。工作副本、运行证据、凭据和插件部署链接不参与回写。快照含私有数据，请保留在本机。
3. 试启期间禁止业务写入。检查 Host PID、API、权限拒绝、工作台握手、含归档和未注册会话的历史清单、已有任务记录、状态数据库与引擎自检。对 DSH v4 日志核对原文件内容，允许首次打开 API 会话时追加格式匹配的 `session/end-seed`。仅当原日志是完整的四项 API 初始配置时，还允许紧随其后的一个 `agent-preset/selected` 事件，预设必须为 `standard`，序号连续且时间不倒退。通过后先持久化健康状态，再由父进程解除写入限制。切换时必须先打开桌面，不能用 `--api-only` 代替。
4. 失败时先保留候选数据，再恢复本实例试启前的快照。若试启中断，下一次启动会重放日志。恢复失败时停止自动尝试，保留诊断材料。保留上一次已验签的安装包，以便原位重新安装。桌面不会从可写缓存自动执行旧二进制文件。

**主动回退** 仅限支持该协议的上一个健康版本。退出应用，另存升级后产生的数据，核对上一包签名、撤销状态及安装路径。原位装回上一包后，首次启动向该版本的桌面可执行文件传入 `--rollback-components`。桌面会保存当前数据，检查会话读写协议，再用旧版试读最新历史。无法确认兼容时停止，不能通过删除 `activation.json` 或改写序号强行降级。旧版尚无组合协议时，按下文的源码回退办法处理隔离验证副本。

**独立制品** 目前仅提供离线目录的签名和暂存接口。独立目录需要专用 Ed25519 信任根、签名用途、有效期、平台、序号和完整文件列表。按摘要核对 `components` 缓存，组合引用写入 `sets`。暂存不会改变当前运行版本。尚未配置生产制品源或发布密钥，Shell、Node、原生二进制继续随安装包交付。

## 版本与安装

在 desktop/ 下执行。用 ../.nvmrc 选择 Node，并核对候选版本要求、package.json 的 engines、Cordis、原生依赖及 Electron 内置 Node。下例使用当前版本，后续替换为目标精确版本。

```sh
# 全新副本先按原锁文件安装升级脚本所需的依赖
npm --prefix .. ci --ignore-scripts
npm run harness:pin -- 0.4.0-alpha.1
npm install --prefix runtime/dsh --package-lock-only --ignore-scripts
npm --prefix .. install --package-lock-only --ignore-scripts
npm --prefix .. ci --ignore-scripts
node ../node_modules/electron/install.js
npm run harness:check
```

`harness:pin` 同步直接依赖、本地覆盖包的版本及第三方声明。解析锁文件前先核对目标版的依赖图，移除确实不再使用的上游包，按目标依赖调整 Cordis 的精确版本。若 npm 仍沿用旧的对等依赖，在临时副本里只重建相关包的锁定记录，核对差异后重新执行 `npm ci` 和 `npm ls --all`。不要强制忽略依赖冲突。

`harness:check` 核对实际开发安装、两份锁、Node 版本要求、Cordis 和 DSH 的依赖范围及五个本地客户端声明。生产锁和开发锁中的同名 DSH、Cordis 包必须具有相同版本和完整性摘要。上游客户端声明改变时，逐项核对注入服务、插槽和能力，再同步本地声明。检查新增插件是否改变工具授权、工作目录或已有模式。`verify-package.mjs` 还会核对安装包中的生产依赖、适配文件摘要、独立工作台及 Host 运行文件集合。

当前版本中，`dsh-hmr` 注入的服务为 `timer`。需锁定提供该名称的 `@deepseek-ai/cordis-plugin-timer`，并通过新建配置和重启测试确认 Host 无待激活插件。仅核对 npm 对等依赖范围无法识别服务名称变更。

## 社区版插件

桌面端的锁文件与社区版兼容声明分别维护。`harness:pin` 不会替用户更换 DSH，也不会自动放宽社区版支持范围。在隔离副本中核对 [兼容版本](../../plugins/dsh/compatibility.json)、Host 引用的服务、工作台插槽和注入列表。两个包都声明 `engines.dsh`，Agent 加载时还会核对实际 CLI。用以下命令从仓库根目录验证原版 Web profile。

```sh
npm run build:community
npm run test:community
CHIPGO_COMMUNITY_BROWSER=chrome npm run test:community
```

最后一条需要本机 Chrome。冒烟测试使用临时空目录和本地 npm 包，覆盖工具注册、后台数据投影和浏览器导航。第三方插件组合、自定义配置与实际物理设计任务不在这项验证范围内。详见[社区版说明](../../plugins/dsh/README.md)。

## 适配与复核

- src/profile.cjs 负责插件组成与显式本地覆盖路径。确认工作区、轨迹、终端、模型选择和智能体预设仍加载本地覆盖。
- ../plugins/dsh/agent/src/harness-runtime.mjs 负责单次工具请求与批处理、对外 schema 的转换。另查 api-host、confirmation、tools 里的会话写入、工具权限、取消和恢复。
- scripts/harness-adapters.mjs 集中声明依赖文件适配，覆盖提示词组装、工作区、主题、聊天、设置和快捷键等。用 tests/harness-adapters.test.js 核对项目删除、插件检索与模式文案，用 tests/harness-compat.test.js 确认按会话筛选的工具列表用于模型请求，工具守卫继续检查实际执行权限。
- 工作区路径由默认环境解析。验证旧记录和新记录分别能找到同一项目，目录授权仍限于已选工作区。核对请求结束、取消、模型错误与会话恢复事件。
- 用 `tests/eda-collaboration.spec.js` 验证真实 DSH 的 Agent Team 看板、两种委派、只读工具、报告回传和预算归集。升级时复核 `subagent/start` 的触发顺序、`rootOf`、会话头、模型请求和用量事件。`tests/dsh-confirmation.test.js` 覆盖越权、旧委派、只读运行查询和交付预留。
- 客户端入口、设置服务及布局变更要分别检查源码与实际渲染。核对 scripts/build-dsh-keyboard.mjs、build-client-brand.mjs、build-dsh-agent-presets.mjs 和 ../plugins/dsh/workbench/src/。

普通构建会验证原始与适配后的 SHA-256。遇到未知文件立即停止。只有在全新安装、逐项审阅上游差异和适配逻辑后，才能执行以下第一条命令生成新的 scripts/client-adapters.json。重复审阅前重新安装依赖。重新从锁文件干净安装后，跳过 review 并检查普通构建能否重现。

```sh
npm run harness:review
npm run build:eda-client
node scripts/build-eda-client.mjs --check
npm run check:source
npm run test:legacy
npm run test:integration
npm run test:ui
```

检查测试报告中的失败与跳过原因。用旧版创建的测试会话复查升级后的读取与续写。检查聊天、工具轨迹、模型与插件设置、工作台、审批、重试和中英文不同窗口尺寸。按仓库 AGENTS.md 启动源码测试版、核对路径并执行环境自检。真实设计只从 Chip-Agent-Bench 默认分支最新版本的 `benchmark/designs/` 选择。在仓库外验证 ORFS 和验收产物，记录基准提交、配置和验证负载。发布前还需按目标平台验证安装包。

## 回退

退出源码测试版，恢复同一回退点的源码、锁文件和 Node，恢复对应依赖或重新执行 npm ci 并构建。若会话格式有变化，先另存升级后产生的记录，再仅恢复源码测试版的备份。复核源码版连接文件和工作区路径，再运行环境自检。
