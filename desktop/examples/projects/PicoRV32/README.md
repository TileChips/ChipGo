# PicoRV32 · ChipGO

## 快速试跑

配置模型并准备本机或 SSH EDA 工具链后，在 ChipGO 的项目列表中选择 **PicoRV32**，从该项目新建对话。可以发送这句话，然后确认执行。

> 请用本项目的默认配置完成 PicoRV32 从 RTL 到 GDSII 的后端实现，并报告时序、DRC 和有向量功耗结果，注明 LVS 跳过原因。

项目采用顶层 `picorv32`、时钟 `clk`、2 ns 周期及 Nangate45 typical。物理配置见 [orfs.json](orfs.json)，运行参数见 [chipgo-input.json](chipgo-input.json)。[功耗测试](tests/power/README.md)使用 RV32I 循环检查写回结果并采集 VCD。

实现和签核共用 [constraints/pnr.sdc](constraints/pnr.sdc)。在示例副本中修改时钟周期时，请同步更新该文件的时钟波形和 `orfs.json` 的 `CLOCK_PERIOD`。

## Quick run

Configure a model and a local or SSH EDA toolchain. Select **PicoRV32** in the ChipGO project list and start a new conversation in that project. Send this prompt and confirm execution.

> Use the project's default configuration to take PicoRV32 from RTL to GDSII. Report timing, DRC and vector-based power. Explain why LVS was skipped.

The project uses top module `picorv32`, clock `clk`, a 2 ns period, and Nangate45 typical. See [orfs.json](orfs.json) for the physical configuration and [chipgo-input.json](chipgo-input.json) for the run parameters. The [power workload](tests/power/README.md) runs an RV32I loop, checks the writeback signature, and captures VCD activity.

Implementation and signoff share [constraints/pnr.sdc](constraints/pnr.sdc). When changing the clock period in a copy of the example, update the clock waveform there and `CLOCK_PERIOD` in `orfs.json`.

PicoRV32 RTL is distributed under the [ISC license](support/licenses/COPYING). The [source revision](support/provenance.json) and [input hashes](chipgo-evaluation-input.json) are included.
