# 更新 DeepSeek Harness

ChipGO 的 EDA 工具、执行状态、审批、故障恢复和工作台由项目维护。升级时只在独立源码副本和测试配置中操作，保留原源码、锁文件、Node、依赖和源码版会话的回退点。禁止启动、写入或借用正式版配置。旧版会话在新版首次写入前做好备份，不能假设旧版能读新版会话。

## 版本与安装

在 desktop/ 下执行。用 .nvmrc 选择 Node，并核对候选版本要求、package.json 的 engines、Cordis、原生依赖及 Electron 内置 Node。下例使用当前版本，后续替换为目标精确版本。

```sh
# 全新副本先按原锁文件安装升级脚本所需的依赖
npm ci --ignore-scripts
npm run harness:pin -- 0.3.0-rc.4
npm install --package-lock-only --ignore-scripts
npm ci --ignore-scripts
node node_modules/electron/install.js
npm run harness:check
```

pin 同步直接依赖、本地覆盖包的版本及第三方声明。应审查锁文件的传递依赖变化、许可证和新增插件。check 核对锁文件中的 DSH 版本与完整性字段、实际安装的 DSH 包和本地客户端清单。若上游客户端声明改变，逐项核对注入服务、插槽和能力，再同步本地声明。不要只更新版本号绕过检查。

## 适配与复核

- dsh-shell/profile.cjs 负责插件组成与显式本地覆盖路径。确认工作区、轨迹、终端、模型选择和智能体预设仍加载本地覆盖。
- dsh-shell/eda/harness-runtime.mjs 负责单次工具请求与批处理、对外 schema 的转换。另查 api-host、confirmation、tools 里的会话写入、工具权限、取消和恢复。
- scripts/harness-adapters.mjs 集中声明依赖文件适配，覆盖提示词组装、工作区、主题、聊天、设置和快捷键等。rc.4 将工具列表移出提示词变换流程，需检查按会话过滤的结果是否仍用于模型请求。执行授权另外由工具守卫检查。
- 用 `tests/eda-collaboration.spec.js` 验证真实 DSH 的 Agent Team 看板、两种委派、只读工具、报告回传和预算归集。升级时复核 `subagent/start` 的触发顺序、`rootOf`、会话头、模型请求和用量事件。`tests/dsh-confirmation.test.js` 覆盖越权、旧委派、只读运行查询和交付预留。
- 客户端入口、设置服务及布局变更要分别检查源码与实际渲染。核对 scripts/build-dsh-keyboard.mjs、build-client-brand.mjs、build-dsh-agent-presets.mjs 和 dsh-shell/eda-client/src/。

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

检查测试报告中的失败与跳过原因。用旧版创建的测试会话复查升级后的读取与续写。检查聊天、工具轨迹、模型与插件设置、工作台、审批、重试和中英文不同窗口尺寸。按仓库 AGENTS.md 启动源码测试版、核对路径并执行环境自检。真实设计只从 ChipMind-Bench 导出，在仓库外验证 ORFS 和验收产物。发布前还需按目标平台验证安装包。

## 回退

退出源码测试版，恢复同一回退点的源码、锁文件和 Node，恢复对应依赖或重新执行 npm ci 并构建。若会话格式有变化，先另存升级后产生的记录，再仅恢复源码测试版的备份。复核源码版连接文件和工作区路径，再运行环境自检。
