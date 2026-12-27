# 开发与验证入口

按[源码启动说明](../../README.zh.md#从源码启动桌面应用)在仓库根目录运行 `npm run setup`。可用 `npm run setup -- --pull-image` 按摘要拉取，或用 `npm run setup -- --build-image` 本地构建。已配置环境可直接运行 `npm run runtime -- pull` 或 `npm run runtime -- build` 切换。如需跳过 Docker 构建缓存，使用 `npm run setup -- --build-image --no-cache`。使用外部 `CHIPGO_RUNTIME_MANIFEST` 时请保留该清单，单独构建时取消设置此变量。`npm run doctor` 只检查现有依赖、客户端和三套工艺，不安装依赖或拉取镜像。`npm run dev` 启动源码测试版。

`npm run clean -- --dry-run` 预览可再生文件。`npm run clean` 删除依赖、生成的客户端、运行时缓存和源码镜像选择文件，保留本机配置、虚拟环境、会话、工程、运行记录和 Docker 镜像。

如需运行代码检查，先执行 `python -m pip install -r desktop/lint-requirements.txt`，再执行 `npm run check`。下列命令在 `desktop/` 中执行。

- `npm test` 和 `npm run test:unit` 构建前端并运行可移植 Node 测试。以 `.integration.test.js` 结尾的桌面测试由 `npm run test:integration` 单独运行。
- `npm run test:ui` 构建前端并运行默认 Playwright 测试。可用 `npm run test:ui -- tests/keyboard-navigation.spec.js` 选择文件。配置好真实后端后，运行 `npm run test:backend`。
- `npm run check:source` 检查指定源码的格式和开发机路径，构建桌面前端，并运行 Node 和 Python 回归。
- `npm run test:ui-fixes` 使用隔离的开发 profile，通过内置 API 检查菜单对齐、会话删除、页面刷新和完整重启。
- `npm run test:chipgo-api` 检查产品 API 和中英文工作台行为。`npm run test:flow-profiles` 检查流程配置。
- `python ../engine/chipgo_engine/tests/run_suite.py --require-iverilog` 强制检查 Icarus 依赖。Ubuntu CI 另运行 `node --test tests/toolchain-setup.test.js`，覆盖 Linux 的 rootless Docker、离线首次启动和临时安装载荷夹具。完整 EDA 和安装验收使用固定工具链及对应平台。

推送至 `main` 和创建拉取请求会运行源码检查。维护者手动触发安装包构建和发布工作流。[贡献指南（英文）](../CONTRIBUTING.md)

## 复验与发布

- 将 `EDA_WORKSPACE` 指向源码根目录。在本机 Docker 和固定镜像就绪后，从 `desktop/` 运行 `EDA_STUDIO_REQUIRE_DOCKER_TESTS=1 npm run test:integration`。该模式要求工具链可用，缺少镜像时会报错。
- EDA 镜像包含支持 HDL 延时与 C++ 驱动的 Verilator 5.040，以及 Icarus Verilog 和 vvp 13.0。
- 为公开候选准备独立源码快照。在 `src/runtime/release-series.json` 将 `channel` 设为 `public`，同步应用版本、锁文件和双语文档。验收文档须包含 `<!-- chipgo-channel: public -->`。私测构建使用 `private`。
- macOS 测试包使用 `npm run dist:macos:arm64`。正式签名机配置 Developer ID、`CSC_NAME` 和 Apple 公证凭据后执行 `npm run dist:macos:release`。验收必须使用通过正式签名检查的安装包。
- 组织仓库的打包工作流仅在 `main` 上为公开渠道的 macOS 验收构建启用签名。请将 `CSC_LINK`、`CSC_KEY_PASSWORD`、`CSC_NAME`、`APPLE_ID`、`APPLE_TEAM_ID`、`APPLE_APP_SPECIFIC_PASSWORD` 配置为 Actions 机密。缺少签名条件时验收会中止。
