# Contributing to ChipGO

[Source map](../ARCHITECTURE.md) · [Documentation](README.md) · [安全报告 / Security](SECURITY.md)

## Run from source

Install Git, Node.js **24.24.0** (see [.nvmrc](../.nvmrc)), Python 3.11+ with pip and Docker with Linux containers. Start Docker. Run these commands at the repository root with a Python environment active.

```sh
npm run setup
npm run doctor
npm run dev
```

Setup installs locked dependencies, prepares Electron and the PDF parser, builds the client and checks the three built-in technologies. It writes `desktop/.env.source` only if absent. Set `EDA_WORKSPACE` to the absolute checkout root. Shell variables take precedence. [Image selection and offline transfer](../toolchain/README.md)

`npm run dev` runs `npm start` in `desktop/`. Keep source and installed profiles, credentials, projects and run data separate. On macOS, use a new `EDA_STUDIO_TEST_DATA` directory and `CHIPGO_TEST_DISPLAY=secondary` for each automated UI test process. Never point tests at an installed profile.

Preview cleanup with `npm run clean -- --dry-run`. `npm run clean` removes generated clients, dependencies, runtime caches and the source image selection. It preserves configuration, sessions, projects, virtual environments and Docker images.

## Verify a change

```sh
python -m pip install -r desktop/lint-requirements.txt
npm run check
```

The default check covers package boundaries, formatting, machine paths, client builds, Node tests and Python tests. Select additional checks from the repository root.

| Area | Command |
| --- | --- |
| Package boundaries and dependency cycles | `npm run test:structure` |
| Core, runner or engine | `npm run test:core`, `npm run test:runner`, `npm run test:engine` |
| Agent and Workbench | `npm run test:agent`, `npm run test:workbench` |
| DSH runtime and Community packages | `npm run harness:check`, `npm run test:community` |
| Required local Docker integration (POSIX) | `EDA_STUDIO_REQUIRE_DOCKER_TESTS=1 npm run test:integration` |
| Desktop UI and local API | `npm run test:e2e`, `npm run test:chipgo-api -w desktop` |
| Registered flows and backend | `npm run test:flow-profiles -w desktop`, `npm run test:backend -w desktop` |
| Client size and history reads | `npm run perf:workbench -- --check` |

Use `PYTHONUTF8=1` on Windows with a legacy code page. Verify installation and updates on each affected platform with a separate profile. See [release checks](en/RELEASING.md) and [Harness upgrades](zh/HARNESS_UPGRADE.md).

## Assets

Edit the [SVG masters](brand/chipgo/) and run `python docs/brand/chipgo/build.py` followed by `npm run build:icons -w desktop` from the repository root. Generated previews stay local.

## Submit a change

Describe the behavior, commands, target platforms and skipped tests. Update the English and Chinese guides together. Remove credentials, private designs, machine paths and sensitive logs. Keep local reports outside the source tree.

## 中文指南

在仓库根目录使用 [.nvmrc](../.nvmrc) 指定的 Node.js、Python 3.11 及以上版本和运行 Linux 容器的 Docker。按上方顺序完成安装、自检和源码启动。`desktop/.env.source` 中的 `EDA_WORKSPACE` 应为仓库根目录的绝对路径。源码版与安装版须使用独立的配置、凭据、工程和会话。

安装 Python 检查依赖后运行 `npm run check`，再按表格补充测试。macOS 界面自动化仅为测试进程设置独立的 `EDA_STUDIO_TEST_DATA` 和 `CHIPGO_TEST_DISPLAY=secondary`。提交时说明行为变化、测试平台和跳过项，同步更新中英文文档。请勿提交本机配置、评审记录、密钥或私有设计。

[行为准则 / Code of conduct](CODE_OF_CONDUCT.md) · [MIT license](../LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
