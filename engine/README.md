# ChipGO EDA engine

The [Node runner](runner/) freezes inputs and controls execution. The [Python bridge](chipgo_engine/harness_bridge.py) receives structured requests and dispatches the selected flow. The [engine inventory](runner/engine-inventory.json) and [execution files](runner/execution-files.json) define the code pinned to a run. Update them when adding runtime dependencies.

## Run and inspect

Run from the repository root after [source setup](../docs/CONTRIBUTING.md). The Docker entry point also accepts `run` and `report`.

```sh
node desktop/scripts/docker-engine.cjs doctor --tag local
npm run test:runner
npm run test:engine
```

Source run data lives under `desktop/eda/.runtime/`. Each attempt records the [seven stages](chipgo_engine/flow-stages.json) in `attempt-NN/stages/`. Each stage has an index, inputs, outputs, scripts and a manifest of origins and hashes. The final stage includes deliverables and independent verification. Inspect the execution receipts for progress and `verdict.json` for acceptance.

## Recovery and verification

- The [implementation parameters](chipgo_engine/implementation-parameters.json) define checkpoint order and the earliest stage affected by each change. Inspect `eda_repair_policy` before restarting. Reuse depends on matching inputs, scripts, toolchain and checkpoint hashes. The engine records reuse in `checkpoint-reuse.json`.
- The [platform registry](chipgo_engine/platforms/index.json) defines the technology and process assets. [Nangate45](chipgo_engine/platforms/nangate45/README.md), [SKY130HD](chipgo_engine/platforms/sky130hd/README.md) and [GF180MCU-C](chipgo_engine/platforms/gf180/README.md) use the same [image lock](chipgo_engine/orfs-lock.json) with different rule decks. Registered script flows use [adapter verification](chipgo_engine/adapter_verification.py).
- The default `physical-signoff` scope leaves `functional_pass` null. Choose `functional-and-physical` to require the frozen functional checks on RTL and the final gates. A power workload alone does not establish functional correctness. [Acceptance and recovery](../docs/en/REPAIR_POLICY.md)
- For vector power, configure [workload configuration](../desktop/examples/projects/PicoRV32/tests/power/workload.json) in the design. The simulator record is `simulator.json`. Automatic selection can retry tool failures or stalls. A failed self-check or invalid waveform remains a failure. [Example workload](../desktop/examples/projects/PicoRV32/tests/power/README.md)

## 引擎与验收

Runner 冻结输入并管理运行，Python 引擎执行七个阶段。按 `attempt-NN/stages/` 中的阶段索引查看输入、脚本、日志和产物。参数变化决定最早重跑的阶段，只有输入和工具链校验通过的检查点才能复用。最终结论见 `verdict.json`。

默认只验收物理结果。需要同时验证 RTL 和门级网表时，确认任务前选择 `functional-and-physical`。功耗仿真只提供活动与功耗数据。内置工艺适用于研究验证，制造签核需要晶圆厂认可的规则和流程。[验收与恢复](../docs/zh/REPAIR_POLICY.md) · [工艺与流程](../docs/zh/FLOW_ADAPTERS.md)
