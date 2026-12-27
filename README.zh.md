<h1 align="center">ChipGO</h1>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/chipgo/chipgo-lockup-dark.svg">
    <img src="docs/brand/chipgo/chipgo-lockup.svg" width="360" alt="ChipGO">
  </picture>
</p>

<p align="center"><strong>用自然语言驱动数字芯片设计。</strong></p>

<p align="center">
  [ <strong>简体中文</strong>｜<a href="README.md">English</a> ]
</p>

<p align="center">
  <a href="https://www.cas.cn/"><img src="https://img.shields.io/badge/CAS-%E4%B8%AD%E5%9B%BD%E7%A7%91%E5%AD%A6%E9%99%A2-005BAC?style=flat-square" alt="中国科学院 (CAS)"></a>
  <a href="#ubuntu-2604-lts-desktop-x64"><img src="https://img.shields.io/badge/Ubuntu%2026.04%20LTS-x64-E95420?style=flat-square&amp;logo=ubuntu&amp;logoColor=white" alt="Ubuntu 26.04 LTS Desktop x64"></a>
  <a href="#macos-apple-silicon"><img src="https://img.shields.io/badge/macOS-Apple%20Silicon-455064?style=flat-square&amp;logo=apple&amp;logoColor=white" alt="macOS Apple Silicon"></a>
  <a href="#windows-11-x64"><img src="https://img.shields.io/badge/Windows%2011-x64-1672CB?style=flat-square" alt="Windows 11 x64"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-237B52?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  [ <a href="#概览">📖 概览</a>｜<a href="#最新动态">🎉 最新动态</a>｜<a href="#快速开始">🚀 快速开始</a>｜<a href="#工作台">🔎 工作台</a>｜<a href="#开源工具">🛠️ 开源工具</a>｜<a href="#开发与文档">📚 开发与文档</a>｜<a href="#论文">📑 论文</a>｜<a href="#联系我们">📬 联系我们</a> ]
</p>

<p align="center">
  <img src="docs/images/chipgo-highlights-zh.gif" width="600" alt="ChipGO 从设计约束到物理验收的 28 秒演示，包含流程回溯、三维版图和布线拥塞热力图">
</p>

<a name="概览"></a>

## 📖 概览

**ChipGO** 是面向数字芯片设计的桌面智能体。打开 RTL 工程，用自然语言说明时钟目标、工艺和允许修改的范围。确认方案后，智能体会在本机或 SSH 服务器上执行综合、布局布线和物理验证。

每次尝试都保留日志、报告和版图检查点。你可以对比两轮实现的时序和面积，从关键路径跳到版图，最后取回 GDSII、网表和验收报告。

<a name="里程碑"></a>
<a name="news"></a>
<a name="最新动态"></a>

## 🎉 最新动态

📢 **2026 年 12 月 26 日** · [**ChipGO v0.1.0**](https://github.com/TileChips/ChipGO/releases/tag/v0.1.0) 已将 DeepSeek Harness 升级至 `0.4.0-alpha.1`。您可以继续原有项目和对话，沿用 ChipGO 工作台、工具权限与 EDA 流程。

<a name="维护计划"></a>
<a name="计划"></a>

🗺️ **计划** · **Spec2GDSII**　我们计划打通数字芯片设计前后端，让智能体从芯片规格出发，完成微架构设计、RTL 生成和功能验证，再经综合、布局布线与物理验证交付 GDSII 版图。

<a name="快速开始"></a>

## 🚀 快速开始

[安装桌面应用](#安装) → [运行内置项目](#运行内置示例) → [连接云服务器（可选）](#远程执行)

<a name="安装"></a>

### 📦 安装桌面应用

下方命令会安装[最新稳定版](https://github.com/TileChips/ChipGO/releases/latest)。以后升级时，重新运行同一条命令即可。首次启动需联网配置 EDA 工具链。开发者也可以[从源码启动](#从源码启动桌面应用)。

**本机 EDA 运行环境**　macOS、Windows 和 Ubuntu 共用一个 `linux/amd64` 镜像，包含 ORFS、工艺库、原生 KLayout 和仿真器。本分支打包的桌面端内置 Python。首次启动可从 [Docker Hub](https://hub.docker.com/r/chipgo/chipgo-toolchain) 拉取锁定镜像，或用内置 [Dockerfile](toolchain/Dockerfile) 在本地构建。验证通过后，后续启动复用该镜像。[离线导入与镜像管理](toolchain/README.md)

**本分支的桌面版**　首次启动推荐选择「从 Docker Hub 拉取」。进入工作台后，在设置中配置模型服务与 API 密钥。在「通用设置 → 运行环境」可查看镜像、快速检查 Docker、运行完整自检，以及预约下次启动时重新拉取或构建。下方下载链接仍指向已发布的稳定版。

<a name="ubuntu-2604-lts-desktop-x64"></a>

#### Ubuntu 26.04 LTS Desktop x64

```bash
curl -fsSL https://raw.githubusercontent.com/TileChips/ChipGO/main/install.sh | bash
```

- **手动安装**　[下载 DEB](https://github.com/TileChips/ChipGO/releases/download/v0.1.0/ChipGO-0.1.0-linux-x64-online.deb)，校验后在下载目录运行 `sudo apt install ./ChipGO-0.1.0-linux-x64-online.deb`，从应用程序菜单打开应用。
- **首次启动**　优先使用现有 Docker。若不可用，按提示授权安装依赖，应用会配置当前用户的 rootless Docker。[环境配置](docs/zh/EDA_ENVIRONMENT.md#ubuntu-local-eda)

<a name="macos-apple-silicon"></a>

#### macOS（Apple Silicon）

```bash
curl -fsSL https://raw.githubusercontent.com/TileChips/ChipGO/main/install.sh | bash
```

- **手动安装**　[下载 DMG](https://github.com/TileChips/ChipGO/releases/download/v0.1.0/ChipGO-0.1.0-macOS-arm64.dmg)，校验后打开，将 ChipGO 拖入「应用程序」，再从那里启动。
- **首次启动**　ChipGO 会启动 Docker Desktop，缺少时自动下载安装。请按提示确认许可和系统权限。Linux 容器由 Docker Desktop 管理，ChipGO 无需额外创建虚拟机。[环境配置](docs/zh/EDA_ENVIRONMENT.md#macos-local-eda)

<a name="windows-11-x64"></a>

#### Windows 11 x64

```powershell
irm https://raw.githubusercontent.com/TileChips/ChipGO/main/install.ps1 | iex
```

- **手动安装**　[下载 EXE](https://github.com/TileChips/ChipGO/releases/download/v0.1.0/ChipGO-0.1.0-windows-x64-online.exe)，校验后运行安装程序，从「开始」菜单打开应用。
- **首次启动**　ChipGO 会检测并按需安装、启动 Docker Desktop。请使用 Linux 容器模式，按系统提示完成授权或重启。Docker Desktop 默认使用 [WSL 2 后端](https://docs.docker.com/desktop/setup/install/windows-install/)，ChipGO 无需额外导入专用的 WSL 发行版。[环境配置](docs/zh/EDA_ENVIRONMENT.md#windows-local-eda)

#### 校验与更新

macOS 应用采用临时签名，未经 Apple 公证。Windows 和 Ubuntu 安装包未做平台签名。系统可能提示无法验证发布者或阻止启动。手动安装前，请在[发行页](https://github.com/TileChips/ChipGO/releases/latest)的 Assets 列表中找到对应安装包，核对 GitHub 显示的 SHA-256。

- **安装校验**　一行命令下载最新稳定版，显示下载百分比和已下载大小。脚本验证发行清单签名、安装包大小和 SHA-256 后，进度条显示 100%，随后显示 ChipGO 字标并开始安装。macOS 还会校验应用签名。[手动校验](docs/zh/RELEASING.md#verify-downloads)
- **环境自检**　打开 **工作台 → 配置 → 运行环境自检**，选择本机，确认 Docker 服务、镜像和工具链均通过检查。若 Docker 服务检查失败，请先确认本机引擎已启动并能运行 Linux 容器。[排查运行环境](docs/zh/EDA_ENVIRONMENT.md)
- **应用更新**　收到更新提示后，先结束任务并备份项目、会话和报告，再选择「立即更新」。升级后重新运行自检。[手动升级](docs/zh/RELEASING.md#upgrade-and-qualification) · [数据目录](docs/zh/AGENT_API.md)

<a name="运行-picorv32"></a>
<a name="运行内置示例"></a>

### ▶️ 运行内置项目

ChipGO 在没有活动对话时显示首页输入框。开始对话后，可从顶部切换到 **工作台** 查看任务和版图。在 **设置 → 提示词模板** 中可以新建、修改或删除本机模板。在新对话的 **提示词模板** 菜单中选择模板后，内容会填入草稿，您可以修改后再发送。

在 **模型设置** 中配置模型服务和凭据。打开内置 [PicoRV32 工程](desktop/examples/projects/PicoRV32/)，新建对话，选择 **提示词模板 → 后端实现**，也可以直接发送下面的提示词。

```text
保持 RTL 不变，按 2 ns 时钟周期完成 PicoRV32 从 RTL 到 GDSII 的实现。
用项目自带的测试台验证 RTL 和布线后的门级网表。
报告时序、DRC、LVS 和基于 VCD 的功耗，并给出 GDSII 文件位置。
```

核对顶层 `picorv32`、时钟 `clk`、周期 `2 ns` 和工艺角 `Nangate45 typical`。确认后，智能体会调用 Yosys、OpenROAD 和 KLayout。你可以在 **流程** 中跟踪进度，在 **总览** 中查看报告和交付物。

**本机实测**　在配备 16 GiB 内存的 Apple Silicon Mac 上，两轮实现共耗时 **18 分 48 秒**，任务累计使用 **7,138,431 个 Token**，其中 6,175,104 个来自缓存读取。

在 2 ns 时钟周期下，建立裕量为 **+0.881 ns**，保持裕量为 **+0.017 ns**。布线和 GDS 版图的 DRC 违例均为 **0**，LVS 和门级工作负载仿真通过。基于 VCD 估算的功耗为 **7.83 mW**。

示例采用 Nangate45 标准单元库和 FreePDK45 规则，适用于研究验证。制造签核需要晶圆厂认可的工艺和流程。[查看约束](desktop/examples/projects/PicoRV32/constraints/pnr.sdc) · [查看功耗测试](desktop/examples/projects/PicoRV32/tests/power/README.md)

<a name="远程执行"></a>

### ☁️ 连接云服务器（可选）

配置 SSH 后，在对话中指定服务器和工作目录。任务在远端运行，进度、报告和版图都可以在桌面端查看。

> 在 SSH 服务器 eda-cloud 上运行，工作目录用 /srv/eda/chipgo，保持现有约束不变。

#### 配置 Ubuntu Server 26.04 LTS x86_64

在服务器上用有 sudo 权限的普通账号运行下方命令。脚本会通过 APT 安装依赖，按摘要拉取工具链，并将当前账号加入 Docker 组。**该组拥有主机管理员权限。**

在服务器上的 ChipGO 仓库根目录执行以下命令。

```bash
sudo bash toolchain/cloud/deploy.sh --ssh-user "$USER"
```

重新登录 SSH，验证主机指纹并确认本机可以通过 OpenSSH 别名连接。打开 **工作台 → 配置 → 运行环境自检**，将执行位置切换到 **SSH 服务器**，填写别名和远端工作目录，测试连接后保存。

[服务器部署](toolchain/cloud/README.md) · [SSH 配置与产物回传](docs/zh/SSH_BACKEND.md)

<a name="工作台"></a>

## 🔎 工作台

<a name="查看运行总览"></a>

### 📊 查看运行总览

在 **总览** 中先看独立验收结论，再对照目标周期检查建立裕量、保持裕量和物理违例。下图展示了这次 PicoRV32 运行的最终结果。

![PicoRV32 运行总览与时序指标](docs/images/chipgo-pico-overview-zh.png)

<a name="回看两轮实现"></a>

### ⏱️ 回看两轮实现

在 **流程** 中沿时间轴查看各阶段的耗时。图中的两轮尝试分别记录了执行和验收过程，选中事件即可查看对应阶段的详情。

![两轮实现的流程时间轴](docs/images/chipgo-pico-flow-zh.png)

<a name="比较各阶段的设计质量"></a>

### 📈 比较各阶段的设计质量

打开 **优化**，对照最差负裕量（WNS）、总负裕量（TNS）、实例面积和 DRC 违例数，找出时序或面积变化最大的阶段。

![各阶段的时序、面积与设计规则检查结果](docs/images/chipgo-pico-stage-qor-zh.png)

<a name="在版图中定位关键路径"></a>

### 📍 在版图中定位关键路径

在 **违例** 中选择一条时序路径，点击 **高亮路径**。左侧版图会标出走线，右侧列出起点、终点、到达时间和要求时间。

![关键路径在版图上的高亮位置](docs/images/chipgo-pico-critical-path-zh.png)

<a name="检查布线与图层"></a>

### 🔬 检查布线与图层

在 **总览 → 版图** 选择布线检查点，切换到交互模式。放大局部区域，按名称搜索网络或实例，用图层开关查看不同金属层上的走线。

![交互版图中的布线与金属层](docs/images/chipgo-pico-layout-zh.png)

<a name="查看布线拥塞热力图"></a>

### 🌡️ 查看布线拥塞热力图

在交互版图中打开 **叠加 → 布线拥塞**。根据左下角的色标找出布线资源紧张的区域，再放大查看局部走线。

![布线拥塞热力图与色标](docs/images/chipgo-pico-congestion-zh.png)

<a name="核对验收结果与交付物"></a>

### ✅ 核对验收结果与交付物

对照 **设计流水线** 和 **物理验收**，逐项检查时序、布线 DRC、版图 DRC 和 LVS。从 **设计产物** 中下载 GDSII、DEF、ODB、网表、SDC 和 SPEF。

![PicoRV32 设计流水线与物理验收结果](docs/images/chipgo-pico-pipeline-zh.png)

<a name="开源工具"></a>

## 🛠️ 开源工具

<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <p><a href="https://www.electronjs.org/"><img src="https://avatars.githubusercontent.com/u/13409222?v=4" alt="Electron" height="38" align="middle"></a>&nbsp;&nbsp;<a href="https://react.dev/"><img src="https://react.dev/images/brand/logo_dark.svg" alt="React" height="38" align="middle"></a></p>
      <strong><a href="https://www.electronjs.org/">Electron</a> · <a href="https://react.dev/">React</a></strong><br>
      Electron 提供跨平台桌面环境，React 渲染对话与工作台。
    </td>
    <td width="33%" align="center" valign="top">
      <p><a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/741a7ae1a55f760398cf93ae3fd9dbd97cb07e90/website/public/favicon.svg" alt="DeepSeek Harness" height="38" align="middle"></a></p>
      <strong><a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a></strong><br>
      管理对话上下文，调用工具并记录执行轨迹。
    </td>
    <td width="33%" align="center" valign="top">
      <p><a href="https://github.com/YosysHQ/yosys"><img src="https://raw.githubusercontent.com/YosysHQ/yosys/f67048a5fb06a16f3cbfe5aa84924cdd9cc68f0d/docs/source/_static/logo.png" alt="Yosys" height="38" align="middle"></a></p>
      <strong><a href="https://github.com/YosysHQ/yosys">Yosys</a></strong><br>
      将 RTL 综合为门级网表，映射到目标工艺的标准单元。
    </td>
  </tr>
  <tr>
    <td width="33%" align="center" valign="top">
      <p><a href="https://github.com/steveicarus/iverilog"><img src="docs/images/icarus-verilog.png" alt="Icarus Verilog" height="38" align="middle"></a>&nbsp;&nbsp;<a href="https://github.com/verilator/verilator"><img src="https://raw.githubusercontent.com/verilator/verilator/e8d4dfa6191842a2c89a16e320bc43e41f66d54e/docs/_static/verilator_logo.png" alt="Verilator" height="38" align="middle"></a></p>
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
      检查版图设计规则（DRC），比对版图与参考网表（LVS）。
    </td>
  </tr>
</table>

内置流程支持 Nangate45、SKY130HD 和 GF180MCU-C。[工艺与流程适配](docs/zh/FLOW_ADAPTERS.md) · [验收与修复](docs/zh/REPAIR_POLICY.md) · [第三方声明](docs/THIRD_PARTY_NOTICES.md)

<a name="开发与文档"></a>

## 📚 开发与文档

| 我想… | 从这里开始 |
| --- | --- |
| 了解执行引擎，接入自己的工具 | [系统架构](docs/zh/ARCHITECTURE.md) · [本地 API](docs/zh/AGENT_API.md) · [流程适配](docs/zh/FLOW_ADAPTERS.md) |
| 排查失败或恢复运行 | [EDA 环境](docs/zh/EDA_ENVIRONMENT.md) · [验收策略](docs/zh/REPAIR_POLICY.md) · [工作台恢复](docs/zh/WORKBENCH-RECOVERY.md) |
| 查看版本与验收范围 | [当前版本](docs/zh/CHANGELOG.md) · [发行说明](docs/zh/RELEASE_NOTES.md) |
| 在自己的 DSH 里试用 | [社区版插件安装与限制](plugins/dsh/README.md#社区版安装) · 推荐使用独立桌面端，社区版不保证可靠性或兼容性。 |
| 贡献代码或反馈问题 | [源码地图](docs/zh/ARCHITECTURE.md#源码地图) · [贡献指南（英文）](docs/CONTRIBUTING.md) · [开发环境](docs/zh/DEVELOPMENT_TOOLS.md) · [安全策略（英文）](docs/SECURITY.md) |

<a name="从源码启动桌面应用"></a>

### 💻 从源码启动桌面应用

准备 Git、Node.js 24.24.0、Python 3.11+ 和 pip，启动支持 Linux 容器的 Docker。在仓库根目录运行以下命令。

```bash
npm run setup
npm run doctor
npm run dev
```

`npm run setup` 安装锁定依赖，构建客户端，在缺少 `desktop/.env.source` 时创建它，并检查三套工艺。默认复用已选镜像，首次使用时按摘要从 Docker Hub 获取。

| 镜像来源 | 首次配置 | 已安装依赖后切换 |
| --- | --- | --- |
| Docker Hub | `npm run setup -- --pull-image` | `npm run runtime -- pull` |
| 本地 Dockerfile | `npm run setup -- --build-image` | `npm run runtime -- build` |

切换后重启桌面端。清理前用 `npm run clean -- --dry-run` 查看范围。[开发与验证](docs/zh/DEVELOPMENT_TOOLS.md)

[品牌资源](docs/brand/chipgo/)包含图标、字标和深浅色组合标。修改 SVG 母版后，先在仓库根目录运行 `python docs/brand/chipgo/build.py`，再到 `desktop/` 运行 `npm run build:icons`。

<a name="论文"></a>

## 📑 论文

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

<a name="contact"></a>
<a name="联系我们"></a>

## 📬 联系我们

- **问题与建议**　欢迎在 [GitHub Issues](https://github.com/TileChips/ChipGO/issues) 反馈。报告故障时，请附上应用版本、操作系统和复现步骤。
- **交流与合作**　联系维护者 [@EricYXZ](https://github.com/EricYXZ)。参与开发请参阅[贡献指南（英文）](docs/CONTRIBUTING.md)。
- **安全问题**　请按[安全策略（英文）](docs/SECURITY.md)私下报告漏洞，避免公开密钥、私有 RTL 或未脱敏的日志。

<a name="许可证"></a>

## 📄 许可证

ChipGO 源码采用 [MIT 许可证](LICENSE)。第三方工具、工艺库和示例 RTL 遵循[各自的许可条款](docs/THIRD_PARTY_NOTICES.md)。
