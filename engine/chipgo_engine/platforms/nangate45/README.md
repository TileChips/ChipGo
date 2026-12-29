# Nangate45

| Setting | Value |
| --- | --- |
| Flow profile | `orfs` |
| Cell library | `NangateOpenCellLibrary` |
| Liberty | `lib/NangateOpenCellLibrary_typical.lib` |
| Routing | `metal2-metal10` |
| DRC | `drc/FreePDK45.lydrc` |
| Native LVS | Unavailable |
| Antenna repair | Buffer isolation |

[Platform settings](platform.json) · [Asset checksums](lock.json) · [Shared image](../../orfs-lock.json)

The pinned ORFS image supplies DRC and CDL. Independent acceptance always runs KLayout DRC. The platform has no native LVS deck, so the verdict records `lvs_mode=skipped_non_native` and `lvs_pass=null`. The local `FreePDK45.lvs` deck remains available for separate research tests.

From the repository root, run `npm run runtime -- check` to verify all three built-in profiles against the [selected image](../../../../toolchain/README.md).

## Standalone Nangate45 LVS connectivity tests

The ORFS image is pinned by `../../orfs-lock.json`.
`lock.json` records the extraction deck revision and the library GDS used to
qualify the model. The ORFS image digest also pins KLayout.

The library's `TAPCELL_X1` is a `CORE WELLTAP` in its LEF. Its GDS has ACTIVE,
CONTACT and metal1 supply spurs, but no NPLUS/PPLUS polygons. An extractor that
recognizes only `active & well & implant` misses these contacts. In particular,
an ORFS log saying “0 tapcells” does not mean zero well contacts: row endcaps
can use this same physical master.

The deck recognizes unimplanted active **only in `TAPCELL_X1`**, excluding poly
and implanted active. It connects that existing active through actual contacts
and metal1; it does not create contacts, change the GDS file, or force a supply
connection. Layers 10001–10003 exist only in the in-memory extraction layout.
Inputs already using those reserved layers are rejected.

Well labels are local to their physical polygons. They provide the names for
cell-level must-connect rules without `connect_global` shorting disconnected
well islands. Circuit/device/port comparison and unresolved must-connect checks
remain required. A geometry count alone cannot certify instance connectivity.

Run the physical regression in the pinned Linux tool container.

```sh
CHIPGO_LVS_INTEGRATION=1 python3 engine/chipgo_engine/tests/test_lvs_connectivity.py
```

It uses the real library inverter and tap cell, with a connected positive case
and isolated-well, missing-contact, tap-power-open, signal-open, short, wrong
label and missing-definition negatives. Original input hashes must not change.
`connectivity_error` and `reference_error` are deterministic failures, not
transient process faults eligible for an unchanged retry.

For the SRAM checks, choose an external design with a Nangate45
OpenRAM catalog and at least two complete sets of GDS and CDL views. Use
the design's `macros/nangate45` directory directly, outside this checkout.

```sh
CHIPGO_LVS_INTEGRATION=1 CHIPGO_LVS_SRAM_VIEWS="$DESIGN/macros/nangate45" \
  python3 engine/chipgo_engine/tests/test_lvs_connectivity.py -k real_sram
```

The fixture connects metal and labels to the macros' actual pin conductors.
It checks top-level ports and transistor counts against the supplied views.
Both the single- and dual-macro wrappers must match. Changing macro geometry
must stop verification before comparison. Swapping two input connections
must identify both mismatched ports.

## 中文说明

Nangate45 没有原生 LVS 规则。独立验收执行 KLayout DRC，并将 LVS 记录为 `skipped_non_native`，`lvs_pass` 为 `null`。以下连接性测试使用单独的研究规则。

固定库的 `TAPCELL_X1` 有实际有源区、接触孔及电源金属，但没有独立的 N+/P+
图形。提取规则根据该库单元已有的接触孔与金属连接阱接触。输入 GDS 保持原始内容。
行端单元同样可能使用 `TAPCELL_X1`，不能以常规 tap 插入数量为零推断没有阱接触。

阱区使用局部标签并沿真实几何追踪，禁止把断开的阱岛全局短接。测试中的正常连接
必须通过，七类真实故障必须失败。芯片仍须通过全部独立验收；研究规则 LVS
通过不等于晶圆厂制造签核。

在源码库外选取有 Nangate45 OpenRAM 目录清单、
至少两套完整 GDS 和 CDL 的工程。将上方命令中的 `DESIGN` 设为源码仓库外
该工程的根目录。测试夹具将顶层金属和标签接到实际引脚导体，根据宏库文件核对
顶层引脚和晶体管数量。单宏和双宏的正确接线都须匹配，修改宏几何应在比较前
被拒绝，互换两根输入信号应准确指出两个错误端口。
