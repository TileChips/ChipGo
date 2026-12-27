# PicoRV32 power workload

[Project configuration](../../orfs.json) · [Testbench](tb.sv) · [Workload](workload.json)

Run the RTL workload from the **PicoRV32 project root** with Python 3.11+ and Icarus Verilog (`iverilog` and `vvp`) on `PATH`. For an isolated run, pass an output directory with `--out`.

```sh
python3 tests/power/run.py
```

The RV32I loop must write 32 to address `0x100`. Check `tests/power/out/simulation.log` for `WORKLOAD_PASS`. A successful run writes `power.vcd` and `activity.json` with the capture window and DUT scope. This script exercises RTL. The implementation flow performs the separate gate-level power analysis.

## 向量功耗仿真

从 **PicoRV32 工程根目录** 执行上方命令。需要 Python 3.11 及以上版本，并能从 `PATH` 调用 `iverilog` 和 `vvp`。脚本读取 `orfs.json`，检查 RV32I 循环向地址 `0x100` 写入的结果是否为 32。

默认输出目录为 `tests/power/out/`，可通过 `--out` 指定其他位置。`simulation.log` 记录自检结果，`power.vcd` 保存活动波形，`activity.json` 记录采样窗口和 DUT 层级。门级功耗由实现流程单独分析。
