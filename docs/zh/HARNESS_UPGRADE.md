# 更新 DeepSeek Harness

ChipGO Desktop 使用独立的 [DSH 运行时](../../desktop/runtime/dsh/package.json)，社区插件单独声明[兼容版本](../../plugins/dsh/compatibility.json)。以下命令均在独立源码副本的 `desktop/` 目录执行。保留可运行的基线副本、两份锁文件与测试数据备份，使用空测试配置。禁止用已安装的正式版、真实会话或凭据做升级和回退验证。

## 检查上游变化

[兼容性工作流](../../.github/workflows/harness-watch.yml)检查上游候选版本。也可以在基线副本中运行以下命令。`CANDIDATE` 指向已安装候选依赖的 `desktop/` 绝对路径。

```sh
npm run harness:check
npm run --silent harness:report -- --compare "$CANDIDATE"
node scripts/harness-version.mjs --check-install "$CANDIDATE"
```

核对 CLI、Cordis 服务、客户端注入和插槽声明。审阅变动的上游源码与适配清单，确认原版行为后再决定是否移除适配。未知文件、未解析的依赖冲突和权限变化都需要处理。

## 更新版本与锁文件

在候选副本中将 `DSH_VERSION` 设为目标精确版本。先安装升级工具，再同步 [开发依赖](../../desktop/package.json) 与生产运行时。核对目标版本要求的 Cordis 服务，按需更新依赖声明。

```sh
npm --prefix .. ci --ignore-scripts
npm run harness:pin -- "$DSH_VERSION"
npm install --prefix runtime/dsh --package-lock-only --ignore-scripts
npm --prefix .. install --package-lock-only --ignore-scripts
npm --prefix .. ci --ignore-scripts
node ../node_modules/electron/install.js
npm run harness:check
```

检查两份锁文件中同名 DSH 与 Cordis 包的版本和完整性摘要。核对客户端声明和第三方许可。`harness:pin` 不会改变用户的全局 DSH 或放宽社区插件版本范围。

## 验证适配与运行行为

在候选源码和依赖审阅完成后，用 `npm run --silent harness:probe` 检查原版工具权限、提示隔离与停止行为。原版探测要求全部通过。受管运行时的允许差异由[资格检查](../../desktop/scripts/harness-qualification.mjs)定义。

```sh
npm run harness:review
npm run build:eda-client
node scripts/build-eda-client.mjs --check
npm run --silent harness:qualify
npm --prefix .. run check
npm run test:integration
npm run test:ui
```

`harness:review` 会更新适配摘要，提交前逐项审阅差异。按[测试要求](../CONTRIBUTING.md)隔离界面与数据，验证工具确认、模型设置、会话读写、工作台和版图窗口。若社区兼容版本也有变化，另行执行[社区插件测试](../../plugins/dsh/README.md)。

## 组件验证与回退

桌面更新以整套安装包为单位。使用隔离测试目录与经过校验的应用包。仅传入基线可验证同版本重启。验证单组件切换时再提供候选路径和组件名，可选 `client`、`host`、`runtime`、`core` 或 `engine`。

```sh
npm run test:component-upgrade -- "$BASELINE_APP"
npm run test:component-upgrade -- "$BASELINE_APP" "$CANDIDATE_APP" client
```

核对组件组合、原测试会话、Host 连接和回退结果。源码回退时恢复完整基线和配套测试数据。若组件、会话协议或签名校验失败，停止试启，保留诊断信息。不要手改激活记录、复用正式版目录或绕过校验。[发布要求](RELEASING.md)
