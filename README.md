<h1 align="center">ChipGO</h1>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/chipgo/chipgo-lockup-dark.svg">
    <img src="docs/brand/chipgo/chipgo-lockup.svg" width="360" alt="ChipGO">
  </picture>
</p>

<p align="center"><strong>Every chip starts with a goal.</strong></p>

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

[Architecture](#architecture) · [Install](#installation) · [Run an example](#run-the-bundled-example) · [Roadmap](#roadmap) · [Build from source](#run-the-desktop-application-from-source) · [Docs](docs/README.md)

<p align="center">
  <img src="docs/images/chipgo-highlights-en.gif" width="600" alt="A 28-second ChipGO demo covering constraints, an implementation retry, the 3D layout, routing congestion and physical verification">
</p>

**ChipGO** is a desktop agent for digital chip design. Tell it what you want your chip to achieve and which constraints it must meet. It makes a plan, runs the EDA tools, and checks the results against your goals.

> Can we cut area by 10% without lowering the clock frequency?

For the **RTL → GDSII** workflow, open an RTL project and confirm the process, allowed changes, and plan. ChipGO then runs synthesis, place and route, and physical verification locally or over SSH.

Each attempt keeps its logs, reports, and layout checkpoints. Compare timing and area across runs, trace a critical path on the layout, and retrieve the GDSII, netlist, and verification reports.

## Architecture

![ChipGO Desktop uses DeepSeek Harness to connect the Workbench and Agent plugins. The Agent and Runner use ChipGO Core policies. The Python engine runs EDA tools locally or over SSH and verifies the results.](docs/images/chipgo-architecture.svg)

The Workbench displays the design and results. The Agent checks the confirmed task against ChipGO Core policies and starts the Runner. Its separate supervisor keeps the EDA job running across Host restarts. The Python engine coordinates the tools and independently verifies the deliverables.

When a timing path misses its target, the lead agent can ask read-only specialists to trace cell and wire delays back to the layout and available RTL sources. For fixed RTL on local ORFS, ChipGO can [compare up to three configurations](docs/en/REPAIR_POLICY.md) from one checkpoint while monitoring routing progress. It retrieves comparable past experiments and checks the chosen configuration against the original constraints in a separate, verified run.

[Source map and data flow](ARCHITECTURE.md) · [EDA engine](engine/README.md) · [Toolchain](toolchain/README.md)

## Installation

**ChipGO Desktop** is the recommended installation. It manages its own DeepSeek Harness (DSH), plugins and data directory. The [Community plugins](plugins/dsh/README.md) run in an existing DSH profile. Third-party plugins and custom settings can conflict, so Community compatibility and reliability are best effort.

The commands below install or update the [latest stable release](https://github.com/TileChips/ChipGO/releases/latest). Manual downloads use the [published installers](https://github.com/TileChips/ChipGO/releases/tag/v0.1.0). To run this checkout, [start from source](#run-the-desktop-application-from-source).

### Ubuntu 26.04 LTS Desktop x64

```bash
curl -fsSL https://raw.githubusercontent.com/TileChips/ChipGO/main/install.sh | bash
```

[Download the DEB](https://github.com/TileChips/ChipGO/releases/download/v0.1.0/ChipGO-0.1.0-linux-x64-online.deb), verify it, and run `sudo apt install ./ChipGO-0.1.0-linux-x64-online.deb` in the download directory. Open the app from the application menu.

### macOS Apple Silicon

```bash
curl -fsSL https://raw.githubusercontent.com/TileChips/ChipGO/main/install.sh | bash
```

[Download the DMG](https://github.com/TileChips/ChipGO/releases/download/v0.1.0/ChipGO-0.1.0-macOS-arm64.dmg), verify it, and open it. Drag ChipGO into Applications and launch it from there.

### Windows 11 x64

```powershell
irm https://raw.githubusercontent.com/TileChips/ChipGO/main/install.ps1 | iex
```

[Download the EXE](https://github.com/TileChips/ChipGO/releases/download/v0.1.0/ChipGO-0.1.0-windows-x64-online.exe), verify it, and run the installer. Open ChipGO from the Start menu.

Keep the computer online during initial setup. Complete the Docker prompts, run the environment check and configure your model provider and credentials. Finish active tasks and back up projects, sessions and reports before upgrading. [Verify the installer](docs/en/RELEASING.md#verify-downloads) · [Local setup](docs/en/EDA_ENVIRONMENT.md) · [SSH execution](docs/en/SSH_BACKEND.md)

## Run the bundled example

Start a conversation in the bundled [PicoRV32 project](desktop/examples/projects/PicoRV32/) and send this request.

```text
Take PicoRV32 from RTL to GDSII at a fixed 2 ns clock period. Keep the RTL unchanged.
Run the bundled testbench on both the RTL and the post-route gate-level netlist.
Report timing, DRC, LVS, and VCD-based power. Include the path to the GDSII file.
```

Review the top module `picorv32`, clock `clk`, period `2 ns`, and `Nangate45 typical` corner. Once you confirm, the agent runs Yosys, OpenROAD, and KLayout. Follow progress in **Flow** and open **Overview** for reports and deliverables.

This example uses the Nangate45 standard-cell library and FreePDK45 rules for research. Manufacturing signoff requires a foundry-approved process and flow. [Timing constraints](desktop/examples/projects/PicoRV32/constraints/pnr.sdc) · [Power workload](desktop/examples/projects/PicoRV32/tests/power/README.md)

## Workbench

Start in Overview with the independent verdict, timing, physical checks and power. Use Flow to inspect attempts and Optimization to compare stages.

![PicoRV32 run overview and timing metrics](docs/images/chipgo-pico-overview-en.png)

<details>
<summary>Flow, design quality and verification</summary>

![Execution timeline for two implementation attempts](docs/images/chipgo-pico-flow-en.png)

![Timing, area and DRC by stage](docs/images/chipgo-pico-stage-qor-en.png)

![PicoRV32 pipeline and physical verification checks](docs/images/chipgo-pico-pipeline-en.png)

</details>

<details>
<summary>Critical paths, routing layers and congestion</summary>

![Critical timing path highlighted on the layout](docs/images/chipgo-pico-critical-path-en.png)

![Interactive routing and metal layer inspection](docs/images/chipgo-pico-layout-en.png)

![Routing congestion heatmap and scale](docs/images/chipgo-pico-congestion-en.png)

</details>

## Roadmap

**RTL → GDSII is the only workflow tested end to end.** Start with an existing RTL design and timing constraints. You can try the [bundled PicoRV32 project](#run-the-bundled-example) or review the [validation scope](docs/en/VALIDATION-0.1.0.md).

- [x] **RTL → GDSII** — Synthesize RTL, place and route the design, check timing and layout, and export GDSII.
- [ ] **Spec → RTL** — Turn a design specification into a microarchitecture and synthesizable RTL, then verify behavior against the specification.
- [ ] **Spec → GDSII** — Generate and verify RTL from a design specification, then complete physical implementation, check the layout, and export GDSII.

## Open-source tools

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

## Run the desktop application from source

Install Git, Node.js 24.24.0 and Python 3.11+ with pip. Start Docker in Linux container mode. Run these commands at the repository root.

```sh
npm run setup
npm run doctor
npm run dev
```

Setup reuses the selected image or pulls the pinned image from [Docker Hub](https://hub.docker.com/r/chipgo/chipgo-toolchain). To build locally from the [Dockerfile](toolchain/Dockerfile), replace the first command with `npm run setup -- --build-image`. One image supplies ORFS, process libraries, upstream KLayout and simulators.

[Documentation](docs/README.md) · [Architecture](ARCHITECTURE.md) · [Local API](docs/en/AGENT_API.md) · [Development and tests](docs/CONTRIBUTING.md) · [Release notes](docs/en/RELEASE_NOTES.md)

## Publications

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

## Contact

- **Questions and feedback** · Open a [GitHub issue](https://github.com/TileChips/ChipGO/issues). For bugs, include the app version, operating system, and steps to reproduce.
- **Collaboration** · Reach out to [@EricYXZ](https://github.com/EricYXZ) or see the [contributing guide](docs/CONTRIBUTING.md) to get started.
- **Security** · Follow the [security policy](docs/SECURITY.md) to report vulnerabilities privately. Keep credentials, proprietary RTL, and unredacted logs out of public issues.

## Acknowledgments

Thank you to the [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) team and contributors for building and maintaining the open-source agent runtime that powers ChipGO.

**ChipGO’s agent framework requires DSH** for conversation state, model calls, tool dispatch and plugin loading. Desktop bundles a [pinned DSH runtime](desktop/runtime/dsh/package.json), so you can use it without installing DSH separately. The [Community plugins](plugins/dsh/README.md) use your own DSH installation.

## License

ChipGO is available under the [MIT license](LICENSE). Third-party tools, process libraries, and example RTL have [their own licenses](docs/THIRD_PARTY_NOTICES.md).
