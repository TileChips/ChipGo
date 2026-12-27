<h1 align="center">ChipGO</h1>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/chipgo/chipgo-lockup-dark.svg">
    <img src="docs/brand/chipgo/chipgo-lockup.svg" width="360" alt="ChipGO">
  </picture>
</p>

<p align="center"><strong>A desktop agent for digital chip design.</strong></p>

<p align="center">
  [ <a href="README.zh.md">简体中文</a>｜<strong>English</strong> ]
</p>

<p align="center">
  <a href="https://english.cas.cn/"><img src="https://img.shields.io/badge/CAS-Chinese%20Academy%20of%20Sciences-005BAC?style=flat-square" alt="Chinese Academy of Sciences (CAS)"></a>
  <a href="#ubuntu-2604-lts-desktop-x64"><img src="https://img.shields.io/badge/Ubuntu%2026.04%20LTS-x64-E95420?style=flat-square&amp;logo=ubuntu&amp;logoColor=white" alt="Ubuntu 26.04 LTS Desktop x64"></a>
  <a href="#macos-apple-silicon"><img src="https://img.shields.io/badge/macOS-Apple%20Silicon-455064?style=flat-square&amp;logo=apple&amp;logoColor=white" alt="macOS Apple Silicon"></a>
  <a href="#windows-11-x64"><img src="https://img.shields.io/badge/Windows%2011-x64-1672CB?style=flat-square" alt="Windows 11 x64"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-237B52?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  [ <a href="#overview">📖 Overview</a>｜<a href="#news">🎉 News</a>｜<a href="#quick-start">🚀 Quick start</a>｜<a href="#workbench">🔎 Workbench</a>｜<a href="#open-source-tools">🛠️ Tools</a>｜<a href="#development-and-documentation">📚 Docs</a>｜<a href="#publications">📑 Publications</a>｜<a href="#contact">📬 Contact</a> ]
</p>

<p align="center">
  <img src="docs/images/chipgo-highlights-en.gif" width="600" alt="A 28-second ChipGO demo covering constraints, an implementation retry, the 3D layout, routing congestion and physical verification">
</p>

<a name="overview"></a>

## 📖 Overview

**ChipGO** is a desktop agent for digital chip design. Open an RTL project, describe your clock target and process, and specify what the agent may change. Once you confirm the plan, the agent runs synthesis, place and route, and physical verification locally or over SSH.

Each attempt keeps its logs, reports, and layout checkpoints. Compare timing and area across attempts, trace a critical path on the layout, and retrieve the GDSII, netlist, and verification reports.

<a name="milestones"></a>
<a name="news"></a>

## 🎉 News

📢 **December 26, 2026** · [**ChipGO v0.1.0**](https://github.com/TileChips/ChipGO/releases/tag/v0.1.0) now uses DeepSeek Harness `0.4.0-alpha.1`. You can continue your projects and conversations with the same ChipGO workbench, tool permissions and EDA workflows.

<a name="roadmap"></a>
<a name="plan"></a>

🗺️ **Plan** · **Spec2GDSII** · We plan to connect microarchitecture design, RTL generation, and functional verification to the physical design flow so the agent can take a chip from its specification through GDSII.

<a name="quick-start"></a>

## 🚀 Quick start

[Install the app](#installation) → [Run the bundled project](#run-the-bundled-example) → [Connect to a cloud server (optional)](#remote-execution)

<a name="installation"></a>

### 📦 Install the desktop app

Run the command for your platform to install the [latest stable release](https://github.com/TileChips/ChipGO/releases/latest). Use the same command for future updates. The first launch requires an internet connection to set up the EDA toolchain. Developers can also [run from source](#run-the-desktop-application-from-source).

**Local EDA runtime** · macOS, Windows and Ubuntu use one `linux/amd64` image for ORFS, process libraries, upstream KLayout and simulation. Desktop builds from this branch bundle Python. On first launch, pull the pinned image from [Docker Hub](https://hub.docker.com/r/chipgo/chipgo-toolchain) or build locally with the bundled [Dockerfile](toolchain/Dockerfile). Desktop reuses the verified image. [Offline imports and image management](toolchain/README.md)

**Desktop builds from this branch** · Choose Pull from Docker Hub on first launch for the shortest setup. Configure the model provider and API key in Settings. Under General → Execution environment, inspect the image, check Docker, run full diagnostics or schedule a pull or rebuild for the next launch. The download links below point to the published stable version.

<a name="ubuntu-2604-lts-desktop-x64"></a>

#### Ubuntu 26.04 LTS Desktop x64

```bash
curl -fsSL https://raw.githubusercontent.com/TileChips/ChipGO/main/install.sh | bash
```

- **Manual installation** · [Download the DEB](https://github.com/TileChips/ChipGO/releases/download/v0.1.0/ChipGO-0.1.0-linux-x64-online.deb), verify it, and run `sudo apt install ./ChipGO-0.1.0-linux-x64-online.deb` in the download directory. Open the app from the application menu.
- **First launch** · ChipGO uses local Docker when available. Otherwise, approve the dependencies for automatic rootless Docker setup. [Environment setup](docs/en/EDA_ENVIRONMENT.md#ubuntu-local-eda)

<a name="macos-apple-silicon"></a>

#### macOS on Apple Silicon

```bash
curl -fsSL https://raw.githubusercontent.com/TileChips/ChipGO/main/install.sh | bash
```

- **Manual installation** · [Download the DMG](https://github.com/TileChips/ChipGO/releases/download/v0.1.0/ChipGO-0.1.0-macOS-arm64.dmg), verify it, and open it. Drag ChipGO into Applications and launch it from there.
- **First launch** · ChipGO starts Docker Desktop and installs it if missing. Accept the license and system permission prompts. Docker Desktop manages the Linux containers. ChipGO does not create an additional virtual machine. [Environment setup](docs/en/EDA_ENVIRONMENT.md#macos-local-eda)

<a name="windows-11-x64"></a>

#### Windows 11 x64

```powershell
irm https://raw.githubusercontent.com/TileChips/ChipGO/main/install.ps1 | iex
```

- **Manual installation** · [Download the EXE](https://github.com/TileChips/ChipGO/releases/download/v0.1.0/ChipGO-0.1.0-windows-x64-online.exe), verify it, and run the installer. Open ChipGO from the Start menu.
- **First launch** · ChipGO detects Docker Desktop, installs it if needed and starts it. Use Linux containers and complete any permission or restart prompts. Docker Desktop defaults to the [WSL 2 backend](https://docs.docker.com/desktop/setup/install/windows-install/). ChipGO does not import a separate WSL distribution. [Environment setup](docs/en/EDA_ENVIRONMENT.md#windows-local-eda)

#### Verification and updates

The macOS app is ad hoc signed and has no Apple notarization. The Windows and Ubuntu installers have no platform signatures. Your system may display a publisher warning or block launch. For manual installation, compare the file’s SHA-256 digest with the value GitHub shows next to the installer under [Assets](https://github.com/TileChips/ChipGO/releases/latest).

- **Installer** · The command downloads the latest stable release and shows the percentage and transferred size. The bar reaches 100% after the script verifies the manifest signature, package size, and SHA-256. The ChipGO banner then appears and installation begins. macOS also checks the app signature. [Manual verification](docs/en/RELEASING.md#verify-downloads)
- **Runtime check** · Open **Workbench → Configuration → Runtime environment check**, select local execution and check that Docker, the images and the toolchain pass. If the Docker service check fails, confirm that the local engine is running and supports Linux containers. [Troubleshooting](docs/en/EDA_ENVIRONMENT.md)
- **Updates** · Finish active runs and back up projects, sessions, and reports before selecting **Update now**. Repeat the environment check after upgrading. [Manual upgrades](docs/en/RELEASING.md#upgrade-and-qualification) · [Data locations](docs/en/AGENT_API.md)

<a name="run-picorv32"></a>
<a name="run-the-bundled-example"></a>

### ▶️ Run the bundled project

When no conversation is open, ChipGO shows the chat input. Once a chat is active, open **Workbench** to inspect runs and layouts. Create, edit or delete local templates in **Settings → Prompt templates**. Selecting a template in a new chat fills the draft so you can review it before sending.

Configure your provider and credentials in **Model settings**. Start a chat in the bundled [PicoRV32 project](desktop/examples/projects/PicoRV32/). Choose **Prompt templates → Physical implementation** or send this prompt.

```text
Take PicoRV32 from RTL to GDSII at a fixed 2 ns clock period. Keep the RTL unchanged.
Run the bundled testbench on both the RTL and the post-route gate-level netlist.
Report timing, DRC, LVS, and VCD-based power. Include the path to the GDSII file.
```

Review the top module `picorv32`, clock `clk`, period `2 ns`, and `Nangate45 typical` corner. Once you confirm, the agent runs Yosys, OpenROAD, and KLayout. Follow progress in **Flow** and open **Overview** for reports and deliverables.

**Sample run** · Two implementation attempts took **18 min 48 s** on an Apple Silicon Mac with 16 GiB of RAM. The task used **7,138,431 tokens**, including 6,175,104 read from cache.

At a 2 ns clock period, setup slack was **+0.881 ns** and hold slack was **+0.017 ns**. Routing and GDS checks both reported **zero DRC violations**. LVS and the gate-level workload simulation passed. Estimated power from VCD activity was **7.83 mW**.

This example uses the Nangate45 standard-cell library and FreePDK45 rules for research. Manufacturing signoff requires a foundry-approved process and flow. [Timing constraints](desktop/examples/projects/PicoRV32/constraints/pnr.sdc) · [Power workload](desktop/examples/projects/PicoRV32/tests/power/README.md)

<a name="remote-execution"></a>

### ☁️ Connect to a cloud server (optional)

Run the tools on a server while you follow progress, read reports, and retrieve the layout from your desktop. Once SSH is configured, select the host in chat.

> Run on the SSH host eda-cloud. Use /srv/eda/chipgo as the working directory and keep the existing constraints.

#### Set up Ubuntu Server 26.04 LTS x86_64

Run this command on the server as a non-root user with sudo access. It installs dependencies through APT, pulls the toolchain by digest, and adds your account to the Docker group. **This group grants administrator privileges on the host.**

Run this command at the repository root on the server.

```bash
sudo bash toolchain/cloud/deploy.sh --ssh-user "$USER"
```

Reconnect over SSH. Verify the host key and test the OpenSSH alias from your desktop. Under **Workbench → Configuration → Runtime environment check**, select **SSH server**, enter the alias and remote workspace path, then test and save the connection.

[Server deployment](toolchain/cloud/README.en.md) · [SSH setup and artifact transfer](docs/en/SSH_BACKEND.md)

<a name="workbench"></a>

## 🔎 Workbench

<a name="review-the-run"></a>

### 📊 Review the run

Start in **Overview** with the independent verification result. Check setup and hold slack against the target clock period, then review physical violations and power.

![PicoRV32 run overview and timing metrics](docs/images/chipgo-pico-overview-en.png)

<a name="trace-both-attempts"></a>

### ⏱️ Trace both attempts

The **Flow** timeline shows how long each stage took across two attempts. Select an event to inspect what happened at that stage.

![Execution timeline for two implementation attempts](docs/images/chipgo-pico-flow-en.png)

<a name="compare-quality-of-results-by-stage"></a>

### 📈 Compare quality of results by stage

In **Optimization**, compare worst negative slack (WNS), total negative slack (TNS), instance area, and DRC counts to see where timing or area changed most.

![Timing, area and DRC by stage](docs/images/chipgo-pico-stage-qor-en.png)

<a name="locate-a-critical-path"></a>

### 📍 Locate a critical path

In **Violations**, select a timing path and choose **Highlight path**. The layout highlights the route in yellow alongside its startpoint, endpoint, arrival time, and required time.

![Critical timing path highlighted on the layout](docs/images/chipgo-pico-critical-path-en.png)

<a name="inspect-routing-and-layers"></a>

### 🔬 Inspect routing and layers

Choose a routing checkpoint under **Overview → Layout** and switch to **Interactive**. Zoom in, search for a net or instance, and toggle metal layers to inspect its routing.

![Interactive routing and metal layer inspection](docs/images/chipgo-pico-layout-en.png)

<a name="explore-routing-congestion"></a>

### 🌡️ Explore routing congestion

Choose **Overlays → Routing congestion** in the interactive layout. Use the color scale in the lower left to identify areas with high routing demand, then zoom in to inspect the wires.

![Routing congestion heatmap and scale](docs/images/chipgo-pico-congestion-en.png)

<a name="verify-the-design-and-collect-deliverables"></a>

### ✅ Verify the design and collect deliverables

Review the design pipeline alongside the physical verification checks for timing, routing DRC, GDS DRC, and LVS. Retrieve the GDSII, DEF, ODB, netlist, SDC, and SPEF from **Artifacts**.

![PicoRV32 pipeline and physical verification checks](docs/images/chipgo-pico-pipeline-en.png)

<a name="open-source-tools"></a>

## 🛠️ Open-source tools

<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <p><a href="https://www.electronjs.org/"><img src="https://avatars.githubusercontent.com/u/13409222?v=4" alt="Electron" height="38" align="middle"></a>&nbsp;&nbsp;<a href="https://react.dev/"><img src="https://react.dev/images/brand/logo_dark.svg" alt="React" height="38" align="middle"></a></p>
      <strong><a href="https://www.electronjs.org/">Electron</a> · <a href="https://react.dev/">React</a></strong><br>
      Electron hosts the desktop app. React renders the chat and workbench.
    </td>
    <td width="33%" align="center" valign="top">
      <p><a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/741a7ae1a55f760398cf93ae3fd9dbd97cb07e90/website/public/favicon.svg" alt="DeepSeek Harness" height="38" align="middle"></a></p>
      <strong><a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a></strong><br>
      Manages conversation context, calls tools, and records the execution trace.
    </td>
    <td width="33%" align="center" valign="top">
      <p><a href="https://github.com/YosysHQ/yosys"><img src="https://raw.githubusercontent.com/YosysHQ/yosys/f67048a5fb06a16f3cbfe5aa84924cdd9cc68f0d/docs/source/_static/logo.png" alt="Yosys" height="38" align="middle"></a></p>
      <strong><a href="https://github.com/YosysHQ/yosys">Yosys</a></strong><br>
      Synthesizes RTL into a gate-level netlist mapped to the target standard cells.
    </td>
  </tr>
  <tr>
    <td width="33%" align="center" valign="top">
      <p><a href="https://github.com/steveicarus/iverilog"><img src="docs/images/icarus-verilog.png" alt="Icarus Verilog" height="38" align="middle"></a>&nbsp;&nbsp;<a href="https://github.com/verilator/verilator"><img src="https://raw.githubusercontent.com/verilator/verilator/e8d4dfa6191842a2c89a16e320bc43e41f66d54e/docs/_static/verilator_logo.png" alt="Verilator" height="38" align="middle"></a></p>
      <strong><a href="https://github.com/steveicarus/iverilog">Icarus Verilog</a> · <a href="https://github.com/verilator/verilator">Verilator</a></strong><br>
      Run testbenches and capture VCD waveforms for power analysis.
    </td>
    <td width="33%" align="center" valign="top">
      <p><a href="https://github.com/The-OpenROAD-Project/OpenROAD"><img src="https://avatars.githubusercontent.com/u/42419825?v=4" alt="OpenROAD" height="38" align="middle"></a></p>
      <strong><a href="https://github.com/The-OpenROAD-Project/OpenROAD">OpenROAD</a></strong><br>
      <a href="https://github.com/The-OpenROAD-Project/OpenROAD-flow-scripts" title="OpenROAD Flow Scripts">ORFS</a> runs synthesis through routing. <a href="https://github.com/The-OpenROAD-Project/OpenSTA">OpenSTA</a> checks timing and estimates power from VCD activity.
    </td>
    <td width="33%" align="center" valign="top">
      <p><a href="https://www.klayout.de/"><img src="https://raw.githubusercontent.com/KLayout/klayout/ec5e3e21cfe716bdf0900e75b0f1ec3f7794c8d6/src/icons/images/logo@2x.png" alt="KLayout" height="38" align="middle"></a></p>
      <strong><a href="https://www.klayout.de/">KLayout</a></strong><br>
      Checks layout rules (DRC) and compares the layout with the reference netlist (LVS).
    </td>
  </tr>
</table>

Built-in flows support Nangate45, SKY130HD, and GF180MCU-C. [Flow profiles](docs/en/FLOW_ADAPTERS.md) · [Verification and repair](docs/en/REPAIR_POLICY.md) · [Third-party notices](docs/THIRD_PARTY_NOTICES.md)

<a name="development-and-documentation"></a>

## 📚 Development and documentation

| I want to… | Start here |
| --- | --- |
| Understand the engine or connect my tools | [Architecture](docs/en/ARCHITECTURE.md) · [Local API](docs/en/AGENT_API.md) · [Flow adapters](docs/en/FLOW_ADAPTERS.md) |
| Diagnose a failure or resume a run | [EDA environment](docs/en/EDA_ENVIRONMENT.md) · [Acceptance policy](docs/en/REPAIR_POLICY.md) · [Workbench recovery](docs/en/WORKBENCH-RECOVERY.md) |
| Check release details and test coverage | [Current release](docs/en/CHANGELOG.md) · [Release notes](docs/en/RELEASE_NOTES.md) |
| Try the plugins in your own DSH | [Community packages and limitations](plugins/dsh/README.md) · Best effort. Desktop is the supported installation. |
| Contribute or report an issue | [Code map](ARCHITECTURE.md) · [Contributing](docs/CONTRIBUTING.md) · [Development setup](docs/en/DEVELOPMENT_TOOLS.md) · [Security policy](docs/SECURITY.md) |

<a name="run-the-desktop-application-from-source"></a>

### 💻 Run the desktop application from source

Install Git, Node.js 24.24.0 and Python 3.11+ with pip. Start Docker in Linux container mode. Run these commands at the repository root.

```bash
npm run setup
npm run doctor
npm run dev
```

`npm run setup` installs locked dependencies, builds the client, creates `desktop/.env.source` if absent and checks three PDKs. It reuses your selection or fetches the pinned Docker Hub image on first use.

| Image source | Initial setup | Switch without reinstalling dependencies |
| --- | --- | --- |
| Docker Hub | `npm run setup -- --pull-image` | `npm run runtime -- pull` |
| Local Dockerfile | `npm run setup -- --build-image` | `npm run runtime -- build` |

Restart Desktop after switching. Preview cleanup with `npm run clean -- --dry-run`. [Development and checks](docs/en/DEVELOPMENT_TOOLS.md)

The [brand assets](docs/brand/chipgo/) include the mark, wordmark and light and dark lockups. After editing the SVG masters, run `python docs/brand/chipgo/build.py` at the repository root, then `npm run build:icons` in `desktop/`.

<a name="publications"></a>

## 📑 Publications

**Paper** · [Agentic Chip Design: A Survey of Architectures, Design Methodologies, and Evaluation](https://www.preprints.org/manuscript/202611.0766)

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

## 📬 Contact

- **Questions and feedback** · Open a [GitHub issue](https://github.com/TileChips/ChipGO/issues). For bugs, include the app version, operating system, and steps to reproduce.
- **Collaboration** · Reach out to [@EricYXZ](https://github.com/EricYXZ) or see the [contributing guide](docs/CONTRIBUTING.md) to get started.
- **Security** · Follow the [security policy](docs/SECURITY.md) to report vulnerabilities privately. Keep credentials, proprietary RTL, and unredacted logs out of public issues.

<a name="license"></a>

## 📄 License

ChipGO is available under the [MIT license](LICENSE). Third-party tools, process libraries, and example RTL have [their own licenses](docs/THIRD_PARTY_NOTICES.md).
