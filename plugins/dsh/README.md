# ChipGO plugins for DeepSeek Harness

[中文说明](#社区版安装) · [Source map](../../ARCHITECTURE.md)

**ChipGO Desktop is the supported installation.** It owns a private profile, a pinned runtime and a verified toolchain. Community mode runs in your own DSH and is best effort. We cannot guarantee reliability or compatibility with other plugins, presets or local settings.

| Component | Desktop | Community |
| --- | --- | --- |
| [Agent](agent/) | Tools, recovery and native services supplied by Desktop | Tools and recovery in a separate engine workspace |
| [Workbench](workbench/) | Electron bridge, settings, native files and updates | Browser workbench through DSH services and a sidebar entry |
| DSH | Managed production lock and tested adaptations | Stock Web profile at the exact version in [compatibility.json](compatibility.json) |
| Provisioning | Desktop checks the engine and runtime | Supply an engine workspace, Python and a toolchain |

Community leaves DSH shell commands, skills, prompts and other plugins under the user's existing policy. ChipGO checks permissions and task confirmation inside its own tools. Use Desktop for profile-wide project isolation.

社区版只在 ChipGO 工具内检查权限和任务确认。普通 DSH 命令、技能、提示词和其他插件沿用用户配置。需要整个会话受工程隔离策略约束时，请使用独立桌面版。

## Try the Community packages

Use Node.js 24.24.0 and a separate checkout for this profile. The shell example below uses POSIX commands. Start in that checkout's root. Check `dsh --version` against [compatibility.json](compatibility.json). Both tarballs declare `engines.dsh`. The Agent verifies the running CLI again before loading its services.

```sh
npm ci
npm run build:community
npm run test:community
```

The test uses the workspace CLI by default. To validate a separate installation, set `CHIPGO_COMMUNITY_DSH` to the absolute path of its `@deepseek-ai/dsh/lib/bin.js`. The declared Community version still applies. Set `CHIPGO_COMMUNITY_BROWSER=chrome` to open the temporary profile in a clean browser and check the workbench.

The following example uses a new DSH home. It leaves existing profiles untouched. Keep the printed directory for subsequent launches. The profile initialization and patch copy are first-run steps only.

```sh
(
  set -eu
  export DSH_HOME="$(mktemp -d)"
  export EDA_WORKSPACE="$PWD"
  echo "$DSH_HOME"
  dsh --profile chipgo --from-default-profile web --dump-config >/dev/null
  profile="$DSH_HOME/profiles/chipgo"
  npm install --prefix "$profile" --offline --ignore-scripts --no-audit --no-fund \
    "$PWD/dist/community/agentic-eda-dsh-plugin-eda-0.2.0.tgz" \
    "$PWD/dist/community/agentic-eda-dsh-client-ui-eda-0.3.0.tgz"
  cp plugins/dsh/community.patch.yml "$profile/cordis.patch.yml"
  dsh --profile chipgo
)
```

Select **ChipGO Workbench** in the sidebar. Use `eda_host` for the binding and `eda_preflight` to check the execution environment before running a flow. On later starts point `DSH_HOME` at the saved directory and `EDA_WORKSPACE` at the same absolute checkout, then run `dsh --profile chipgo`.

For an existing user Web profile, install the tarballs in that profile and merge the two entries from [community.patch.yml](community.patch.yml) into its patch array. Keep existing entries and avoid duplicate IDs. Never reinitialize an existing profile or point it at Desktop data. To remove the plugins, first stop active runs and the profile, then remove the two entries and uninstall the two packages from that profile.

## 社区版安装

推荐安装 **ChipGO Desktop**。社区版供已有 DSH 的用户自行组合插件，其他插件、预设、权限和本地设置都可能影响运行，项目不保证可靠性或兼容性。

1. 准备独立的 ChipGO 源码目录和 Node.js 24.24.0。用 `dsh --version` 核对[当前支持的精确版本](compatibility.json)。在仓库根目录执行上面的构建和测试命令。
2. 首次试用时，按上面的脚本创建空的 DSH 主目录，在 Web profile 安装两个本地 npm 包。保留打印出来的目录。已有 profile 只需安装包并合并[两条插件记录](community.patch.yml)，不能用初始化命令或复制文件覆盖原有配置。
3. 后续启动时，给当前进程指定原来的 `DSH_HOME` 和绝对路径 `EDA_WORKSPACE`，运行 `dsh --profile chipgo`。在侧栏打开 **ChipGO 工作台**。用 `eda_host` 检查绑定，用 `eda_preflight` 确认工具链可用。

插件包包含 Host 需要的 Core、Runner 和引擎元数据。物理设计需要单独配置引擎工作区、Python 和工具链，详见[执行环境](#execution-environment)。社区版不启动 Desktop 本地控制 API，不接管会话删除、内置技能、离线手册和安装更新。请勿与正式版或源码测试版共用工作区、会话或凭据。

## Execution environment

The plugin packages include Core, the Runner and engine metadata. They use the engine checkout named by `EDA_WORKSPACE`. The example above starts DSH with the plugins. To run local ORFS with Docker, first run `npm run setup` and `npm run doctor` at the root of the separate checkout. Stop the trial profile. From the same checkout, set `DSH_HOME` to your saved DSH home directory and run the following on macOS or Linux.

```sh
node --input-type=module <<'JS'
import {spawnSync} from 'node:child_process';
import {existingDocker} from './desktop/tooling/local.mjs';
const runtime = await existingDocker(process.cwd());
const result = spawnSync('dsh', ['--profile', 'chipgo'], {
  env: {...process.env, ...runtime}, stdio: 'inherit'
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
JS
```

The launcher reads the verified image selection and resolves Docker and Python for this process. Check the binding with `eda_host` and run `eda_preflight` before submitting a task. For remote execution see [SSH setup](../../docs/en/SSH_BACKEND.md).

社区插件不会自动安装桌面运行环境。在独立源码副本中执行 `npm run setup` 和 `npm run doctor`。退出首次试用的 DSH 后，在同一副本根目录将 `DSH_HOME` 指向已保存的目录，并使用上面的命令为 DSH 加载本机 Docker 配置。不要与桌面版共用配置或工作区。

## Verification and upgrades

- `npm run test:structure` enforces the import boundary. The [Host contract](agent/src/host-services.cjs) defaults to Community. The [Desktop adapter](../../desktop/src/agent-host.cjs) supplies native services during managed startup.
- `npm run test:community` builds both packages and installs them offline in a disposable stock Web profile. It verifies Host registration and a background projection. Set `CHIPGO_COMMUNITY_BROWSER=chrome` with Chrome installed to exercise navigation and rendering. This smoke test makes no model request or physical design run.
- To evaluate an upstream change, test the new CLI in an isolated checkout. Review the version pin, service imports, client injection list and slots together. Retest both packages on stock DSH before declaring a new Community version. Desktop retains its [own upgrade and rollback checks](../../docs/zh/HARNESS_UPGRADE.md).

## Plugin entry points

- The [Agent](agent/host.mjs) binds tools to the active session. [Run control](agent/src/runs.mjs) owns timeouts, supervisor requests and recovery. [Desktop services](agent/src/host-services.cjs) are optional in Community mode.
- The [Desktop](workbench/src/client.jsx) and [Community](workbench/src/community.jsx) clients share [panels](workbench/src/panels/) and [data loading](workbench/src/data/loader.mjs). Run `npm run test:workbench` from the root to check the clients. Use `npm run build:workbench -w desktop` to stage the Desktop plugin.
