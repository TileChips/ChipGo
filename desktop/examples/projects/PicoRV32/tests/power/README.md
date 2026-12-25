# PicoRV32 向量功耗仿真

执行 RV32I 加法和条件分支循环，核对对地址 0x100 的整字写入以及结果 32。

从本项目的 chipgo/ 目录运行。Linux 或 WSL 需要 Python 3.12 和Icarus Verilog 12（iverilog 和 vvp）。

```bash
python3 tests/power/run.py
```

入口读取本项目的 orfs.json。结果写入 tests/power/out/，可用 --out 指定其他目录。activity.json 记录负载状态、采样窗口和实际 DUT scope，可供 OpenROAD 的 read_vcd -scope 使用。simulation.log 保存自检结果。
