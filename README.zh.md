<p align="center">
  <a href="https://chipgo.ac.cn/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/brand/chipgo/chipgo-lockup-dark.svg">
      <img src="docs/brand/chipgo/chipgo-lockup.svg" width="330" alt="ChipGO">
    </picture>
  </a>
  <br>
  <strong>每一颗芯片，都始于一个目标。</strong>
  <br>
  <a href="README.zh.md" title="简体中文"><img src="docs/brand/chipgo/readme/nav/lang-zh-active.svg" alt="简体中文" height="40"></a><a href="README.md" title="English"><img src="docs/brand/chipgo/readme/nav/lang-en.svg" alt="English" height="40"></a>
</p>

<p align="center">
  <a href="https://chipgo.ac.cn/"><img src="docs/brand/chipgo/readme/nav/website-zh.svg" height="33" alt="官网"></a>
  <a href="#安装"><img src="docs/brand/chipgo/readme/nav/install-zh.svg" height="33" alt="安装"></a>
  <a href="#系统架构"><img src="docs/brand/chipgo/readme/nav/architecture-zh.svg" height="33" alt="系统架构"></a>
  <a href="#运行内置示例"><img src="docs/brand/chipgo/readme/nav/example-zh.svg" height="33" alt="运行示例"></a>
  <a href="#工作台"><img src="docs/brand/chipgo/readme/nav/workbench-zh.svg" height="33" alt="工作台"></a>
  <a href="#路线图"><img src="docs/brand/chipgo/readme/nav/roadmap-zh.svg" height="33" alt="路线图"></a>
  <a href="#从源码启动桌面应用"><img src="docs/brand/chipgo/readme/nav/source-zh.svg" height="33" alt="源码启动"></a>
  <a href="docs/README.md"><img src="docs/brand/chipgo/readme/nav/docs-zh.svg" height="33" alt="文档"></a>
</p>

<p align="center">
  <a href="https://www.cas.cn/"><img src="docs/brand/chipgo/readme/badges/cas-zh.svg" height="25" alt="中国科学院 (CAS)"></a>
  <a href="#ubuntu-2604-lts-desktop-x64"><img src="docs/brand/chipgo/readme/badges/ubuntu.svg" height="25" alt="Ubuntu 26.04 LTS Desktop x64"></a>
  <a href="#macos-apple-silicon"><img src="docs/brand/chipgo/readme/badges/macos.svg" height="25" alt="macOS Apple Silicon"></a>
  <a href="#windows-11-x64"><img src="docs/brand/chipgo/readme/badges/windows.svg" height="25" alt="Windows 11 x64"></a>
  <a href="LICENSE"><img src="docs/brand/chipgo/readme/badges/license.svg" height="25" alt="MIT 许可证"></a>
</p>

<p align="center">
  <img src="docs/images/chipgo-highlights-zh.gif" width="600" alt="ChipGO 从设计约束到物理验收的 28 秒演示，包含流程回溯、三维版图和布线拥塞热力图">
</p>

**ChipGO** 是面向数字芯片设计的桌面智能体。告诉它你想让芯片做到什么、哪些约束必须满足。它会制定方案，调用 EDA 工具完成设计，并对照你的目标逐项验证。

> 保持主频不变，面积还能再小 10% 吗？

以 **RTL → GDSII** 为例，打开 RTL 工程，确认工艺、允许修改的范围和执行方案。ChipGO 随后会在本机或 SSH 服务器上自动执行综合、布局布线和物理验证。

每次尝试都保留日志、报告和版图检查点。你可以对比各轮实现的时序和面积，在版图上追踪关键路径，最后取回 GDSII、网表和验收报告。

## <img src="docs/brand/chipgo/readme/icons/architecture.svg" width="32" align="absmiddle" alt="">系统架构

![ChipGO Desktop 通过 DeepSeek Harness 连接工作台和 Agent 插件。Agent 与 Runner 使用 ChipGO Core 的策略，Python 引擎调度本地或远端 EDA 工具并独立验收。](docs/images/chipgo-architecture.svg)

Workbench 展示工程和运行结果。Agent 根据 ChipGO Core 的策略核对用户确认的任务，再交给 Runner 执行。Runner 的独立监督进程让 EDA 任务在 Host 重启期间继续运行。Python 引擎负责调度工具并独立验收交付物。

遇到时序违例时，主智能体可以请只读分析智能体沿设计图追踪单元与连线延迟，核对版图和可用的 RTL 源码位置。固定 RTL 的本地 ORFS 任务支持从同一检查点[并行比较最多三种配置](docs/zh/REPAIR_POLICY.md)，并在布线时跟踪进度。ChipGO 会检索可比的历史实验，选定的配置还要在原始约束下正式运行并独立验收。

[源码地图与数据流](ARCHITECTURE.md#系统架构) · [EDA 引擎](engine/README.md#引擎与验收) · [工具链](toolchain/README.md)

## <img src="docs/brand/chipgo/readme/icons/install.svg" width="32" align="absmiddle" alt="">安装

推荐使用 **ChipGO Desktop**。独立桌面版管理自己的 DeepSeek Harness（DSH）、插件和数据目录。已有 DSH 的用户也可以安装[社区插件](plugins/dsh/README.md#社区版安装)。第三方插件或自定义配置可能发生冲突，社区版不保证兼容性和可靠性。

以下命令安装或更新 [GitHub 最新稳定版](https://github.com/TileChips/ChipGO/releases/latest)。手动下载链接对应[已发布的安装包](https://github.com/TileChips/ChipGO/releases/tag/v0.1.1)。要运行当前源码，请使用[源码启动](#从源码启动桌面应用)。

### <img src="docs/brand/chipgo/readme/icons/ubuntu.svg" width="28" align="absmiddle" alt="">Ubuntu 26.04 LTS Desktop x64

```bash
curl -fsSL https://raw.githubusercontent.com/TileChips/ChipGO/main/install.sh | bash
```

[下载 DEB](https://github.com/TileChips/ChipGO/releases/download/v0.1.1/ChipGO-0.1.1-linux-x64-online.deb)，校验后在下载目录运行 `sudo apt install ./ChipGO-0.1.1-linux-x64-online.deb`，从应用程序菜单打开应用。

### <img src="docs/brand/chipgo/readme/icons/macos.svg" width="28" align="absmiddle" alt="">macOS Apple Silicon

```bash
curl -fsSL https://raw.githubusercontent.com/TileChips/ChipGO/main/install.sh | bash
```

[下载 DMG](https://github.com/TileChips/ChipGO/releases/download/v0.1.1/ChipGO-0.1.1-macOS-arm64.dmg)，校验后打开，将 ChipGO 拖入「应用程序」，再从那里启动。

### <img src="docs/brand/chipgo/readme/icons/windows.svg" width="28" align="absmiddle" alt="">Windows 11 x64

```powershell
irm https://raw.githubusercontent.com/TileChips/ChipGO/main/install.ps1 | iex
```

[下载 EXE](https://github.com/TileChips/ChipGO/releases/download/v0.1.1/ChipGO-0.1.1-windows-x64-online.exe)，校验后运行安装程序，从「开始」菜单打开应用。

首次启动请保持联网，按需完成 Docker 的系统授权。ChipGO 自动检查并复用本地工具镜像，缺失时自动下载，无需选择来源。在模型设置中填写服务地址和凭据。升级前结束运行中的任务并备份工程、会话和报告。[校验安装包](docs/zh/RELEASING.md#verify-downloads) · [本机环境](docs/zh/EDA_ENVIRONMENT.md) · [SSH 远程执行](docs/zh/SSH_BACKEND.md)

## <img src="docs/brand/chipgo/readme/icons/example.svg" width="32" align="absmiddle" alt="">运行内置示例

打开内置 [PicoRV32 工程](desktop/examples/projects/PicoRV32/)，新建对话并发送以下请求。

```text
保持 RTL 不变，按 2 ns 时钟周期完成 PicoRV32 从 RTL 到 GDSII 的实现。
用项目自带的测试台验证 RTL 和布线后的门级网表。
报告时序、DRC、LVS 状态和基于 VCD 的功耗，并给出 GDSII 文件位置。
```

核对顶层 `picorv32`、时钟 `clk`、周期 `2 ns` 和工艺角 `Nangate45 typical`。确认后，智能体会调用 Yosys、OpenROAD 和 KLayout。你可以在 **流程** 中跟踪进度，在 **总览** 中查看报告和交付物。

示例采用 Nangate45 标准单元库和 FreePDK45 研究规则。该平台没有原生 LVS 规则，工作台将该项标为“已跳过（无原生 LVS）”。制造签核需要晶圆厂认可的工艺和流程。[查看约束](desktop/examples/projects/PicoRV32/constraints/pnr.sdc) · [查看功耗测试](desktop/examples/projects/PicoRV32/tests/power/README.md)

## <img src="docs/brand/chipgo/readme/icons/workbench.svg" width="32" align="absmiddle" alt="">工作台

在总览中查看独立验收结论，核对时序、物理违例与功耗。在流程中查看尝试记录，在优化页对比不同阶段的结果。

![PicoRV32 运行总览与时序指标](docs/images/chipgo-pico-overview-zh.png)

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <a href="docs/images/chipgo-pico-flow-zh.png"><img src="docs/images/chipgo-pico-flow-zh.png" alt="两轮实现的流程时间轴" width="100%"></a><br>
      <strong>流程记录</strong>
    </td>
    <td width="50%" align="center" valign="top">
      <a href="docs/images/chipgo-pico-stage-qor-zh.png"><img src="docs/images/chipgo-pico-stage-qor-zh.png" alt="各阶段的时序、面积与设计规则检查结果" width="100%"></a><br>
      <strong>阶段对比</strong>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <a href="docs/images/chipgo-pico-pipeline-zh.png"><img src="docs/images/chipgo-pico-pipeline-zh.png" alt="PicoRV32 设计流水线与物理验收结果" width="100%"></a><br>
      <strong>物理验收</strong>
    </td>
    <td width="50%" align="center" valign="top">
      <a href="docs/images/chipgo-pico-critical-path-zh.png"><img src="docs/images/chipgo-pico-critical-path-zh.png" alt="关键路径在版图上的高亮位置" width="100%"></a><br>
      <strong>关键路径</strong>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <a href="docs/images/chipgo-pico-layout-zh.png"><img src="docs/images/chipgo-pico-layout-zh.png" alt="交互版图中的布线与金属层" width="100%"></a><br>
      <strong>布线图层</strong>
    </td>
    <td width="50%" align="center" valign="top">
      <a href="docs/images/chipgo-pico-congestion-zh.png"><img src="docs/images/chipgo-pico-congestion-zh.png" alt="布线拥塞热力图与色标" width="100%"></a><br>
      <strong>拥塞热图</strong>
    </td>
  </tr>
</table>

## <img src="docs/brand/chipgo/readme/icons/roadmap.svg" width="32" align="absmiddle" alt="">路线图

**目前只有 RTL → GDSII 流程经过端到端测试。** 使用时请准备好 RTL 设计和时序约束。你可以先运行[内置 PicoRV32 示例](#运行内置示例)，或查看[验证范围](docs/zh/VALIDATION-0.1.1.md)。

- [x] **RTL → GDSII** — 从 RTL 开始，完成综合、布局布线、时序与版图检查，导出 GDSII。
- [ ] **Spec → RTL** — 根据设计规格确定微架构，生成可综合的 RTL，并对照规格验证功能。
- [ ] **Spec → GDSII** — 从设计规格生成并验证 RTL，再完成物理实现、版图检查和 GDSII 导出。

## <img src="docs/brand/chipgo/readme/icons/tools.svg" width="32" align="absmiddle" alt="">开源工具

<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <p><a href="https://www.electronjs.org/"><img src="https://avatars.githubusercontent.com/u/13409222?v=4" alt="Electron" height="34" align="middle"></a>&nbsp;<a href="https://react.dev/"><img src="https://react.dev/images/brand/logo_dark.svg" alt="React" height="34" align="middle"></a></p>
      <strong><a href="https://www.electronjs.org/">Electron</a> · <a href="https://react.dev/">React</a></strong><br>
      Electron 提供跨平台桌面环境，React 渲染对话与工作台。
    </td>
    <td width="33%" align="center" valign="top">
      <p><a href="https://github.com/deepseek-ai/deepseek-harness"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/apps/desktop/resources/icon.svg"><img src="https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/apps/web/public/favicon.svg" alt="DeepSeek Harness" height="38" align="middle"></picture></a></p>
      <strong><a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a></strong><br>
      管理对话上下文，调用工具并记录执行轨迹。
    </td>
    <td width="33%" align="center" valign="top">
      <p><a href="https://github.com/YosysHQ/yosys"><img src="https://raw.githubusercontent.com/YosysHQ/yosys/f67048a5fb06a16f3cbfe5aa84924cdd9cc68f0d/docs/source/_static/logo.png" alt="Yosys" width="173" align="middle"></a></p>
      <strong><a href="https://github.com/YosysHQ/yosys">Yosys</a></strong><br>
      将 RTL 综合为门级网表，映射到目标工艺的标准单元。
    </td>
  </tr>
  <tr>
    <td width="33%" align="center" valign="top">
      <p><a href="https://github.com/steveicarus/iverilog"><img src="docs/images/icarus-verilog.png" alt="Icarus Verilog" height="34" align="middle"></a>&nbsp;<a href="https://github.com/verilator/verilator"><img src="https://raw.githubusercontent.com/verilator/verilator/e8d4dfa6191842a2c89a16e320bc43e41f66d54e/docs/_static/verilator_logo.png" alt="Verilator" height="34" align="middle"></a></p>
      <strong><a href="https://github.com/steveicarus/iverilog">Icarus Verilog</a> · <a href="https://github.com/verilator/verilator">Verilator</a></strong><br>
      运行测试台，记录信号翻转并生成 VCD 波形。
    </td>
    <td width="33%" align="center" valign="top">
      <p><a href="https://github.com/The-OpenROAD-Project/OpenROAD"><img src="https://avatars.githubusercontent.com/u/42419825?v=4" alt="OpenROAD" height="38" align="middle"></a></p>
      <strong><a href="https://github.com/The-OpenROAD-Project/OpenROAD">OpenROAD</a></strong><br>
      <a href="https://github.com/The-OpenROAD-Project/OpenROAD-flow-scripts" title="OpenROAD Flow Scripts">ORFS</a> 串联综合、布局和布线，<a href="https://github.com/The-OpenROAD-Project/OpenSTA">OpenSTA</a> 分析时序与功耗。
    </td>
    <td width="33%" align="center" valign="top">
      <p><a href="https://www.klayout.de/"><img src="https://raw.githubusercontent.com/KLayout/klayout/ec5e3e21cfe716bdf0900e75b0f1ec3f7794c8d6/src/icons/images/logo@2x.png" alt="KLayout" height="38" align="middle"></a></p>
      <strong><a href="https://www.klayout.de/">KLayout</a></strong><br>
      检查版图设计规则（DRC），在支持原生 LVS 的工艺上比对版图与参考网表。
    </td>
  </tr>
</table>

内置流程支持 Nangate45、SKY130HD 和 GF180MCU-C。[工艺与流程适配](docs/zh/FLOW_ADAPTERS.md) · [验收与修复](docs/zh/REPAIR_POLICY.md) · [第三方声明](docs/THIRD_PARTY_NOTICES.md)

## <img src="docs/brand/chipgo/readme/icons/source.svg" width="32" align="absmiddle" alt="">从源码启动桌面应用

准备 Git、Node.js 24.24.0、Python 3.11 及以上版本和 pip。启动 Docker 并选择 Linux 容器。在仓库根目录运行以下命令。

```sh
npm run setup
npm run doctor
npm run dev
```

默认复用已选镜像，首次配置从 [Docker Hub](https://hub.docker.com/r/chipgo/chipgo-toolchain) 按摘要拉取。要从 [Dockerfile](toolchain/Dockerfile) 本地构建，将第一条命令换为 `npm run setup -- --build-image`。同一镜像提供 ORFS、工艺库、原生 KLayout 和仿真器。

[全部文档](docs/README.md) · [架构与源码](ARCHITECTURE.md) · [本地 API](docs/zh/AGENT_API.md) · [开发与测试](docs/CONTRIBUTING.md) · [发行说明](docs/zh/RELEASE_NOTES.md)

## <img src="docs/brand/chipgo/readme/icons/publications.svg" width="32" align="absmiddle" alt="">论文

**论文** · [Agentic Chip Design: A Survey of Architectures, Design Methodologies, and Evaluation](https://www.preprints.org/manuscript/202611.0766)

```bibtex
@misc{xing-agentic-chip-design-survey,
  author    = {Xing, Mingzhe and Dai, Bowei and Ye, Xuanzhe and
               Zeng, Boyuan and Li, Ziqi and Chen, Shudong and
               Li, Bing and Shi, Hailong and Li, Zhiqiang and
               Jia, Hanbo and Di, Zhixiong and Jia, Tianyu and
               Yao, Zhicheng and Zhang, Bin and Xu, Zhiwei and
               Liu, Peipei and Tian, Chang and Mao, Hangyu},
  title     = {{Agentic Chip Design: A Survey of Architectures,
               Design Methodologies, and Evaluation}},
  year      = {2026},
  publisher = {Preprints.org},
  keywords  = {agent, chip design, large language model, hardware architecture},
  url       = {https://www.preprints.org/manuscript/202611.0766}
}
```

## <img src="docs/brand/chipgo/readme/icons/contact.svg" width="32" align="absmiddle" alt="">联系我们

- **问题与建议**　欢迎在 [GitHub Issues](https://github.com/TileChips/ChipGO/issues) 反馈。报告故障时，请附上应用版本、操作系统和复现步骤。
- **交流与合作**　联系维护者 [@EricYXZ](https://github.com/EricYXZ)。参与开发请参阅[贡献指南](docs/CONTRIBUTING.md)。
- **安全问题**　请按[安全策略（英文）](docs/SECURITY.md)私下报告漏洞，避免公开密钥、私有 RTL 或未脱敏的日志。

## <img src="docs/brand/chipgo/readme/icons/thanks.svg" width="32" align="absmiddle" alt="">致谢

感谢 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 团队和社区贡献者提供并持续维护这一开源智能体运行时。

**ChipGO 的智能体框架强依赖 DSH**，会话管理、模型调用、工具调度和插件加载都由 DSH 提供。桌面版已内置[固定版本的 DSH](desktop/runtime/dsh/package.json)，无需单独安装。[社区插件](plugins/dsh/README.md#社区版安装)则使用你自己安装的 DSH。

## <img src="docs/brand/chipgo/readme/icons/license.svg" width="32" align="absmiddle" alt="">许可证

ChipGO 源码采用 [MIT 许可证](LICENSE)。第三方工具、工艺库和示例 RTL 遵循[各自的许可条款](docs/THIRD_PARTY_NOTICES.md)。
